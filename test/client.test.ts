import { staticSessionProvider } from "@mgcrea/unifi-protect";
import { describe, expect, it } from "vitest";

import { buildQuery, DriveClient } from "#/client/drive";
import { DriveApiError } from "#/client/errors";
import { calledInit, calledUrl, fetchMock, jsonResponse } from "#test/helpers";

const client = (fetch: ReturnType<typeof fetchMock>, maxRetries = 0): DriveClient =>
  new DriveClient({
    origin: "https://192.168.1.2/",
    session: staticSessionProvider({ cookie: "TOKEN=t", "x-csrf-token": "c" }),
    fetch: fetch as unknown as typeof globalThis.fetch,
    maxRetries,
    minIntervalMs: 0,
  });

describe("DriveClient", () => {
  it("prefixes the Drive API root and keeps the generation in the path", async () => {
    const fetch = fetchMock(async () => jsonResponse({ ok: 1 }));
    await client(fetch).get("v2/storage");
    expect(calledUrl(fetch)).toBe("https://192.168.1.2/proxy/drive/api/v2/storage");
  });

  it("sends the session headers and never follows a redirect", async () => {
    const fetch = fetchMock(async () => jsonResponse({}));
    await client(fetch).get("v2/storage");
    const init = calledInit<{ headers: Record<string, string>; redirect: string }>(fetch);
    expect(init.headers.cookie).toBe("TOKEN=t");
    expect(init.headers["x-csrf-token"]).toBe("c");
    expect(init.redirect).toBe("manual");
  });

  it("unwraps a v1 envelope to its data", async () => {
    const fetch = fetchMock(async () =>
      jsonResponse({
        err: null,
        type: "collection",
        data: [{ id: 1 }],
        offset: 0,
        limit: 0,
        total: 1,
      }),
    );
    expect(await client(fetch).v1("v1/users")).toEqual([{ id: 1 }]);
  });

  it("surfaces the useful half of a v1 error, which is metadata.error", async () => {
    // What the console answers for a stats window it does not like.
    const fetch = fetchMock(async () =>
      jsonResponse(
        {
          err: { msg: "Bad Request", data: [], metadata: { error: "bad interval value" } },
          type: "single",
          data: null,
        },
        400,
      ),
    );
    const err = await client(fetch)
      .v1("v1/systems/storage-io-stats")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriveApiError);
    expect((err as Error).message).toMatch(/Bad Request — bad interval value/);
  });

  it("treats a v1 envelope carrying err as a failure even under a 200", async () => {
    const fetch = fetchMock(async () =>
      jsonResponse({
        err: { msg: "Snapshot storage low", code: "E_SNAPSHOT" },
        type: "single",
        data: null,
      }),
    );
    await expect(client(fetch).v1("v1/snapshots/shared/x")).rejects.toThrow(/Snapshot storage low/);
  });

  it("retries a 5xx and then succeeds", async () => {
    let n = 0;
    const fetch = fetchMock(async () =>
      ++n === 1
        ? new Response("", { status: 503, headers: { "Retry-After": "0" } })
        : jsonResponse({ ok: true }),
    );
    expect(await client(fetch, 2).get("v2/storage")).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("explains a 404 in terms of Drive releases", async () => {
    const fetch = fetchMock(async () =>
      jsonResponse({ err: { msg: "Not Found", code: "E_NOT_FOUND" } }, 404),
    );
    await expect(client(fetch).get("v2/expansions/info")).rejects.toThrow(/Drive version/);
  });

  it("reads UniFi OS paths outside the Drive proxy", async () => {
    const fetch = fetchMock(async () => jsonResponse({}));
    await client(fetch).getOs("/api/system");
    expect(calledUrl(fetch)).toBe("https://192.168.1.2/api/system");
  });
});

describe("buildQuery", () => {
  it("joins arrays with commas, which is how Drive takes types and severities", () => {
    expect(buildQuery({ severities: ["high", "very_high"], limit: 5, skip: undefined })).toBe(
      "?severities=high%2Cvery_high&limit=5",
    );
  });
});

describe("DriveClient path containment", () => {
  // Each of these resolved outside /proxy/drive/api before the resolved URL
  // was checked: WHATWG URL parsing treats %2e%2e and backslashes as `..`.
  const escapes = [
    "%2e%2e/%2e%2e/%2e%2e/api/users",
    "v2\\..\\..\\..\\api\\users",
    ".%2E/.%2E/.%2E/api/system",
  ];

  it("refuses a path that resolves outside the Drive API, locally", () => {
    const c = client(fetchMock(async () => jsonResponse({})));
    for (const p of escapes) expect(() => c.url(p), p).toThrow(/resolves outside/);
  });

  it("refuses it in cloud mode too, where the escape would reach other consoles", () => {
    const c = new DriveClient({
      origin: "https://api.ui.com/v1/connector/consoles/CONSOLE",
      session: staticSessionProvider({ "x-api-key": "k" }),
      fetch: fetchMock(async () => jsonResponse({})) as unknown as typeof globalThis.fetch,
      minIntervalMs: 0,
    });
    expect(() => c.url("%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/hosts")).toThrow(/resolves outside/);
    expect(c.url("v2/storage")).toBe(
      "https://api.ui.com/v1/connector/consoles/CONSOLE/proxy/drive/api/v2/storage",
    );
  });
});

describe("DriveClient retries and paging", () => {
  it("does not retry a write on 5xx, which may already have been acted on", async () => {
    const fetch = fetchMock(async () => new Response("", { status: 502 }));
    await expect(client(fetch, 3).write("POST", "v1/snapshots/shared/x")).rejects.toThrow(/502/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("still retries a write on 429, which the console refused before acting", async () => {
    let n = 0;
    const fetch = fetchMock(async () =>
      ++n === 1
        ? new Response("", { status: 429, headers: { "Retry-After": "0" } })
        : jsonResponse({}),
    );
    await client(fetch, 3).write("POST", "v1/snapshots/shared/x");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("follows v1 pages until total, as the console pages snapshots at 256", async () => {
    const all = Array.from({ length: 5 }, (_, i) => ({ id: i }));
    const fetch = fetchMock(async (url) => {
      const q = new URL(String(url)).searchParams;
      const offset = Number(q.get("offset") ?? 0);
      return jsonResponse({
        err: null,
        type: "collection",
        data: all.slice(offset, offset + 2),
        offset,
        limit: 2,
        total: 5,
      });
    });
    expect(await client(fetch).v1("v1/snapshots/shared/x")).toEqual(all);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("passes a bare v1 body through, as file-sharing/info answers", async () => {
    const fetch = fetchMock(async () => jsonResponse({ enabled: true }));
    expect(await client(fetch).v1("v1/file-sharing/info")).toEqual({ enabled: true });
  });
});
