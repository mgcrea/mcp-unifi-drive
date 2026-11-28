import { RequestPacer, sleep, type Logger, type SessionProvider } from "@mgcrea/unifi-protect";

import { DriveApiError } from "#/client/errors";
import { PRIVATE_API_PATH } from "#/config";

/** Array values are joined with commas, which is how Drive takes `types` and `severities`. */
export type Query = Record<string, string | number | boolean | string[] | undefined>;

export const buildQuery = (query: Query | undefined): string => {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    params.append(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
};

/**
 * The `v1` envelope. Every v1 endpoint answers `{err, type, data}`, and
 * collections add `offset`, `limit` and `total`. `err` is null on success and
 * `{msg, code?, data?, metadata?}` otherwise — and the useful part of a failure
 * is usually in `metadata.error` ("bad interval value"), not in `msg` ("Bad
 * Request").
 */
type V1Envelope<T> = {
  err: { msg?: string; code?: string; metadata?: { error?: string } } | null;
  type: "single" | "collection";
  data: T;
  offset?: number;
  limit?: number;
  total?: number;
};

const isV1Envelope = (body: unknown): body is V1Envelope<unknown> =>
  typeof body === "object" && body !== null && "err" in body && "type" in body && "data" in body;

const safeJsonParse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/** Enough for 5,000 snapshots at the default page size; a guard, not a limit anyone reaches. */
const MAX_PAGES = 20;

/** The longest a retry will wait, whatever Retry-After asks for. */
const MAX_RETRY_DELAY_MS = 10_000;

const backoffMs = (attempt: number): number => Math.min(1000 * 2 ** attempt, 8000);

const retryAfterMs = (res: Response): number | undefined => {
  const value = res.headers.get("Retry-After");
  if (value === null) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.max(seconds, 0) * 1000 : undefined;
};

/** Pull the most specific human message out of either envelope generation. */
const upstreamMessage = (body: unknown): string | undefined => {
  if (typeof body === "string") return body.length > 0 && body.length < 200 ? body : undefined;
  if (typeof body !== "object" || body === null) return undefined;
  const err = (body as { err?: unknown }).err;
  if (typeof err === "object" && err !== null) {
    const { msg, code, metadata } = err as V1Envelope<unknown>["err"] & object;
    const detail = metadata?.error;
    return [msg, detail && detail !== msg ? detail : undefined, code ? `(${code})` : undefined]
      .filter(Boolean)
      .join(" — ");
  }
  const message =
    (body as { message?: unknown; error?: unknown }).message ?? (body as { error?: unknown }).error;
  return typeof message === "string" ? message : undefined;
};

export type DriveClientOptions = {
  /** Console origin (local) or connector console URL (cloud), no trailing slash. */
  origin: string;
  session: SessionProvider;
  fetch: typeof fetch;
  maxRetries?: number;
  userAgent?: string;
  logger?: Logger | undefined;
  /**
   * Floor on the gap between requests. Much lower than the Protect client's
   * 500 ms: a UNAS is not also routing the network, and a health check makes a
   * dozen sequential calls that the person is waiting on.
   */
  minIntervalMs?: number;
  /** Per-request timeout. A NAS that has wedged must fail a tool call, not hang it. */
  timeoutMs?: number;
};

/**
 * The Drive API client. Paths are relative to `/proxy/drive/api` and carry
 * their generation: callers write `v2/storage` or `v1/systems/info`.
 *
 * Session handling (login, CSRF, the 2FA challenge, the cached cookie) and TLS
 * pinning come from `@mgcrea/unifi-protect`, which is UniFi OS code that
 * happens to live in the Protect client. Its `ProtectClient` cannot be reused
 * because it hard-codes the `/proxy/protect/api` prefix; this is the same
 * retry discipline under the Drive prefix.
 */
export class DriveClient {
  readonly origin: string;
  readonly #session: SessionProvider;
  readonly #fetch: typeof fetch;
  readonly #maxRetries: number;
  readonly #userAgent: string;
  readonly #logger: Logger | undefined;
  readonly #pacer: RequestPacer;
  readonly #timeoutMs: number;

  constructor(opts: DriveClientOptions) {
    this.origin = opts.origin.replace(/\/+$/, "");
    this.#session = opts.session;
    this.#fetch = opts.fetch;
    this.#maxRetries = opts.maxRetries ?? 3;
    this.#userAgent = opts.userAgent ?? "mcp-unifi-drive";
    this.#logger = opts.logger;
    this.#pacer = new RequestPacer(opts.minIntervalMs ?? 100);
    this.#timeoutMs = opts.timeoutMs ?? 20_000;
  }

  /**
   * Absolute URL for a path relative to the Drive API root.
   *
   * The result is checked AFTER URL resolution, because that is where a path
   * escapes: WHATWG URL parsing treats `%2e%2e`, `.%2E` and `\` as parent
   * segments too, so a string check for `..` alone let
   * `%2e%2e/%2e%2e/%2e%2e/api/users` reach UniFi OS's admin list — and, in
   * cloud mode, other consoles behind the connector, with the API key attached.
   */
  url(path: string, query?: Query): string {
    const root = `${this.origin}${PRIVATE_API_PATH}/`;
    const resolved = new URL(`${root}${path.replace(/^\/+/, "")}`);
    if (!resolved.href.startsWith(root)) {
      throw new Error(
        `"${path}" resolves outside ${PRIVATE_API_PATH}. Paths are relative to the Drive API ` +
          "and may not climb out of it.",
      );
    }
    return `${resolved.origin}${resolved.pathname}${buildQuery(query)}`;
  }

  /** Absolute URL for a UniFi OS path outside the Drive proxy, e.g. `/api/system`. */
  osUrl(path: string, query?: Query): string {
    return `${this.origin}/${path.replace(/^\/+/, "")}${buildQuery(query)}`;
  }

  /**
   * One authenticated request, retried on 401 (after a re-login) and 429, and
   * — for reads only — on 5xx. A write is not retried on 5xx: a 502 from the
   * cloud connector can arrive after the console already acted, and retrying
   * would take a second snapshot or start a second backup run. 401 and 429 are
   * safe to retry because the console refused the request before acting.
   *
   * Redirects are not followed: UniFi OS answers a rejected session with a 302
   * to its login page, and following it would turn an auth failure into an
   * HTML body parsed as data.
   */
  async #send(method: string, url: string, body: unknown): Promise<Response> {
    const bodyText = body === undefined ? undefined : JSON.stringify(body);
    let attempt = 0;
    for (;;) {
      const auth = await this.#session.headers();
      this.#logger?.debug?.(`${method} ${url} (attempt ${attempt + 1})`);
      const res = await this.#pacer.run(() =>
        this.#fetch(url, {
          method,
          headers: {
            ...auth,
            Accept: "application/json",
            "User-Agent": this.#userAgent,
            ...(bodyText !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(bodyText !== undefined ? { body: bodyText } : {}),
          redirect: "manual",
          signal: AbortSignal.timeout(this.#timeoutMs),
        }),
      );
      if (res.status === 401 && attempt < this.#maxRetries) {
        this.#logger?.warn?.("HTTP 401 — re-authenticating and retrying");
        this.#session.invalidate();
        attempt += 1;
        continue;
      }
      const retryable = res.status === 429 || (method === "GET" && res.status >= 500);
      if (retryable && attempt < this.#maxRetries) {
        // Capped: a console mid-update can ask for minutes, and a tool call
        // the person is waiting on should fail and say so instead.
        const delay = Math.min(retryAfterMs(res) ?? backoffMs(attempt), MAX_RETRY_DELAY_MS);
        this.#logger?.warn?.(`HTTP ${res.status} — retrying in ${delay}ms`);
        await sleep(delay);
        attempt += 1;
        continue;
      }
      return res;
    }
  }

  async #json(method: string, url: string, path: string, body?: unknown): Promise<unknown> {
    const res = await this.#send(method, url, body);
    const text = await res.text();
    const parsed = text.trim() === "" ? null : safeJsonParse(text);
    if (!res.ok) {
      throw new DriveApiError(errorMessage(res, method, path, parsed), {
        status: res.status,
        path,
        errors: parsed,
      });
    }
    // A v1 endpoint can report failure inside a 200.
    if (isV1Envelope(parsed) && parsed.err) {
      throw new DriveApiError(
        `Drive ${method} ${path} failed: ${upstreamMessage(parsed) ?? "unknown error"}`,
        { status: res.status, path, errors: parsed.err },
      );
    }
    return parsed;
  }

  /** A request against the Drive API, returned exactly as the console sent it. */
  request<T = unknown>(
    method: string,
    path: string,
    opts: { query?: Query; body?: unknown } = {},
  ): Promise<T> {
    return this.#json(method, this.url(path, opts.query), path, opts.body) as Promise<T>;
  }

  get<T = unknown>(path: string, query?: Query): Promise<T> {
    return this.request<T>("GET", path, query ? { query } : {});
  }

  /**
   * A v1 read with the envelope removed. A collection comes back as the whole
   * array: v1 collections ARE paged — a shared drive's snapshot list defaults
   * to 256 per page and takes `offset`/`limit`, verified live — so pages are
   * followed until `total` is reached. A body that is not an envelope (some
   * v1 paths, like `file-sharing/info`, answer bare) is returned as it is.
   */
  async v1<T = unknown>(path: string, query?: Query): Promise<T> {
    const body = await this.get(path, query);
    if (!isV1Envelope(body)) return body as T;
    if (!Array.isArray(body.data)) return body.data as T;
    const items: unknown[] = [...body.data];
    const total = body.total ?? items.length;
    for (let page = 0; items.length < total && page < MAX_PAGES; page += 1) {
      const next = await this.get(path, {
        ...query,
        offset: items.length,
        limit: body.limit || items.length || 256,
      });
      const data = isV1Envelope(next) && Array.isArray(next.data) ? next.data : [];
      if (data.length === 0) break; // a console that stops short must not loop
      items.push(...data);
    }
    return items as T;
  }

  /** A write. Both generations; a v1 envelope is unwrapped on the way out. */
  async write<T = unknown>(
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    opts: { query?: Query; body?: unknown } = {},
  ): Promise<T> {
    const body = await this.request(method, path, opts);
    return (isV1Envelope(body) ? body.data : body) as T;
  }

  /** A UniFi OS read outside the Drive proxy, e.g. `/api/system` for app updates. */
  getOs<T = unknown>(path: string): Promise<T> {
    return this.#json("GET", this.osUrl(path), path) as Promise<T>;
  }
}

/** Status-aware prose, because this is the text someone acts on. */
const errorMessage = (res: Response, method: string, path: string, body: unknown): string => {
  const upstream = upstreamMessage(body);
  const base =
    `Drive ${method} ${path} failed: HTTP ${res.status} ${res.statusText}`.trim() +
    (upstream ? ` — ${upstream}` : "");
  if (res.status === 401 || res.status === 403) {
    return (
      `${base}. The account may lack Drive permissions, or be read-only while this call needs ` +
      "write access. In cloud mode a 403 can also mean the API key belongs to an organization " +
      "that does not include this console."
    );
  }
  if (res.status === 404) {
    return (
      `${base}. Check the id or name came from a listing on THIS console. The Drive API is ` +
      "undocumented and Ubiquiti moves endpoints between releases, so the Drive version from " +
      "unifi_drive_get_system is the next thing to check."
    );
  }
  if (res.status >= 300 && res.status < 400) {
    return `${base}. The console redirected the request, which usually means the session was rejected.`;
  }
  return base;
};
