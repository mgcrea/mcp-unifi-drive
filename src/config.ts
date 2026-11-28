import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { z } from "zod";

/**
 * The private (undocumented) Drive API, mounted under UniFi OS's proxy. It is
 * the API the Drive web app itself calls. Unlike Network and Protect, Drive
 * 4.4 ships no documented Integration API to prefer over it.
 *
 * Two generations live side by side and the web app uses both at once. `v1`
 * wraps every answer in `{err, type, data, offset, limit, total}`; `v2` returns
 * the object bare. `client/drive.ts` hides the difference.
 *
 * Nothing here is contractual, and Ubiquiti moves endpoints between Drive
 * releases. `unifi_drive_get_system` reports the running version so a mismatch
 * is visible, and `unifi_drive_request` reaches anything that moved without a
 * code change.
 */
export const PRIVATE_API_PATH = "/proxy/drive/api";

/** UniFi OS's own auth surface, which is NOT under the Drive proxy path. */
export const LOGIN_PATH = "/api/auth/login";

/**
 * How this server reaches the console.
 *
 * `local` talks to the UNAS on your LAN and authenticates the way the Drive web
 * app does: a UniFi OS login yielding a session cookie and a CSRF token.
 *
 * `cloud` goes through Ubiquiti's Site Manager connector at api.ui.com, which
 * forwards to the same console and authenticates with nothing but an API key.
 * The connector forwards the private Protect API (verified there); that it
 * forwards `/proxy/drive/api` too is the same mechanism but has NOT been
 * verified against a live UNAS — `unifi_drive_auth_status` makes a real call,
 * so it is the way to find out.
 */
export const MODES = ["local", "cloud"] as const;
export type Mode = (typeof MODES)[number];

const CLOUD_BASE = "https://api.ui.com/v1/connector/consoles";

/**
 * What people actually type. Rejecting a reasonable synonym is a self-inflicted
 * support question, and these are the words the other UniFi servers accept.
 */
const MODE_ALIASES: Record<string, Mode> = {
  console: "local",
  unifios: "local",
  "unifi-os": "local",
  unifi_os: "local",
  os: "local",
  lan: "local",
  remote: "cloud",
  "site-manager": "cloud",
  sitemanager: "cloud",
  connector: "cloud",
};

/** Resolve a user-supplied mode, accepting the common synonyms. */
export const normalizeMode = (value: string): Mode | undefined => {
  const key = value.trim().toLowerCase();
  if ((MODES as readonly string[]).includes(key)) return key as Mode;
  return MODE_ALIASES[key];
};

/** Bounds shared by the resolved config, the config file and `envNumber`. */
const MaxRetries = z.number().int().nonnegative().max(10);

const ConfigSchema = z
  .object({
    mode: z.enum(MODES).default("local"),
    /**
     * Derived, never user-set. `mode` has a default, so its value alone cannot
     * tell you whether the user chose it — which matters when explaining why a
     * credential was ignored.
     */
    modeSource: z.enum(["explicit", "inferred", "default", "invalid"]).default("default"),
    /** Console origin, e.g. `https://192.168.1.2` or `https://10.0.0.2:8443`. Local mode. */
    baseUrl: z.string().min(1).optional(),
    /** Site Manager console id, from `GET https://api.ui.com/v1/hosts`. Cloud mode. */
    consoleId: z.string().min(1).optional(),
    /** Site Manager API key, created at unifi.ui.com. Cloud mode. */
    apiKey: z.string().min(1).optional(),
    username: z.string().min(1).optional(),
    password: z.string().min(1).optional(),
    /**
     * A 2FA code is single-use and expires in ~30s, so it is only ever useful
     * for a one-shot `unifi_drive_auth_login`, never for an unattended start.
     */
    totp: z.string().min(1).optional(),
    /**
     * On by default, and satisfiable by IP: the console's certificate is pinned
     * on first contact and verified as its own anchor thereafter, with the host
     * name check replaced by a fingerprint comparison. A UNAS presents the same
     * self-signed `CN=unifi.local` certificate, with no IP SAN, as every other
     * UniFi OS console. Turning verification off stays scoped to this server's
     * own requests, never the whole process.
     */
    verifyTls: z.boolean().default(true),
    /** Where the pinned console certificate is remembered across restarts. */
    trustFile: z.string().min(1),
    /** SHA-256 of the certificate, hex, separators ignored. Makes the trust explicit. */
    fingerprint: z.string().min(1).optional(),
    allowWrites: z.boolean().default(false),
    sessionFile: z.string().min(1),
    maxRetries: MaxRetries.default(3),
    /**
     * Configuration problems that are worth saying out loud but must never stop
     * the server. Reported by unifi_drive_auth_status and the startup banner.
     */
    issues: z.array(z.string()).default([]),
  })
  .strict()
  .superRefine(() => {
    // Deliberately EMPTY, and deliberately still here as the place someone will
    // look to add a rule.
    //
    // Nothing about a half-configured install may be an error. `parse` throws on
    // any issue, and a throw from loadConfig exits the process — which shows in
    // the client as a bare "MCP error -32000: Connection closed" with stderr
    // swallowed, so the message explaining what to fix never reaches anyone.
    //
    // Incomplete configurations collect into `issues` in loadConfig instead,
    // and surface through unifi_drive_auth_status as data.
  });

export type Config = z.infer<typeof ConfigSchema>;

/**
 * The on-disk config document. Keys are camelCase to mirror `Config` rather
 * than the env var names: this is a typed JSON file, not a shell.
 *
 * `.strict()` on purpose — a typo'd `userName` must be an error. Silently
 * ignoring an unknown key looks exactly like "that setting had no effect",
 * which is the worst way to learn your credentials came from somewhere else.
 */
const FileConfigSchema = z
  .object({
    // A string, normalized in resolveMode: the file must accept the same
    // synonyms as UNIFI_DRIVE_MODE, or "console" works in one and kills startup
    // in the other.
    mode: z.string().min(1).optional(),
    host: z.string().min(1).optional(),
    consoleId: z.string().min(1).optional(),
    apiKey: z.string().min(1).optional(),
    username: z.string().min(1).optional(),
    password: z.string().min(1).optional(),
    verifyTls: z.boolean().optional(),
    trustFile: z.string().min(1).optional(),
    fingerprint: z.string().min(1).optional(),
    allowWrites: z.boolean().optional(),
    sessionFile: z.string().min(1).optional(),
    maxRetries: MaxRetries.optional(),
  })
  .strict();

export type FileConfig = z.infer<typeof FileConfigSchema>;

/**
 * Normalize whatever someone pasted into a console origin, preserving the port.
 *
 *   "192.168.1.2"                 -> "https://192.168.1.2"
 *   "10.0.0.2:8443"               -> "https://10.0.0.2:8443"
 *   "https://unas.lan/drive/dashboard" -> "https://unas.lan"
 *
 * Everything after the origin is discarded — a pasted `/drive/dashboard` URL
 * would otherwise be prefixed onto every call. `https` is forced: UniFi OS
 * redirects plain HTTP, and following that would send the session cookie over
 * cleartext on the first hop.
 */
export const normalizeBaseUrl = (raw: string): string => {
  const trimmedRaw = raw.trim().replace(/\/+$/, "");
  const withScheme = /^https?:\/\//i.test(trimmedRaw) ? trimmedRaw : `https://${trimmedRaw}`;
  const url = new URL(withScheme);
  // `url.host` rather than `hostname` so an explicit :port is kept.
  return `https://${url.host}`;
};

/**
 * Read a boolean env var. A value that is neither spelling of yes nor of no is
 * reported and ignored — never read as false: `UNIFI_DRIVE_VERIFY_TLS=enabled`
 * used to switch certificate checks OFF without a word.
 */
const envBool = (name: string, env: NodeJS.ProcessEnv, issues: string[]): boolean | undefined => {
  const t = trimmed(env[name])?.toLowerCase();
  if (t === undefined) return undefined;
  if (["1", "true", "yes", "on"].includes(t)) return true;
  if (["0", "false", "no", "off"].includes(t)) return false;
  issues.push(`${name} is "${env[name]}", which is neither true nor false. It was ignored.`);
  return undefined;
};

/** Maps "" to undefined, so an empty env var means "unset" rather than "empty". */
const trimmed = (value: string | undefined): string | undefined => {
  const t = value?.trim();
  return t ? t : undefined;
};

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** `readFileSync` does not expand `~`, but it is the natural thing to write in a config file. */
export const expandTilde = (path: string): string =>
  path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;

/**
 * Where the config file lives, most specific first: an explicit override, then
 * the XDG location, then the conventional `~/.config`.
 */
export const resolveConfigPath = (env: NodeJS.ProcessEnv = process.env): string => {
  const explicit = trimmed(env.UNIFI_DRIVE_CONFIG);
  if (explicit) return expandTilde(explicit);
  const base = trimmed(env.XDG_CONFIG_HOME) ?? join(homedir(), ".config");
  return join(expandTilde(base), "unifi-drive", "config.json");
};

/** The session file sits beside the config file unless told otherwise. */
export const resolveSessionPath = (env: NodeJS.ProcessEnv = process.env): string =>
  join(dirname(resolveConfigPath(env)), "session.json");

/**
 * Where the console's pinned certificate is remembered, beside the session it
 * authenticates. Not a secret, but it decides what this server will talk to.
 */
export const resolveTrustPath = (env: NodeJS.ProcessEnv = process.env): string =>
  join(dirname(resolveConfigPath(env)), "trust.json");

/**
 * The session file holds a live console cookie, so being readable by other
 * users is worth saying out loud. A warning and not an error: refusing to start
 * would be a worse trade for someone on a single-user machine.
 */
export const warnIfGroupReadable = (path: string): void => {
  if (process.platform === "win32") return; // mode bits mean nothing here
  try {
    if (statSync(path).mode & 0o077) {
      process.stderr.write(
        `[unifi-drive] ${path} is readable by other users. Run: chmod 600 ${path}\n`,
      );
    }
  } catch {
    // Not worth failing startup over.
  }
};

/**
 * Read the config file, treating "absent" as "contributes nothing". Every other
 * failure throws and names the path, so a malformed file is never mistaken for
 * a missing one.
 */
const readConfigFile = (path: string): FileConfig => {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Could not read the config file (${path}): ${message(err)}`, { cause: err });
  }

  warnIfGroupReadable(path);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`The config file (${path}) is not valid JSON: ${message(err)}`, { cause: err });
  }

  const result = FileConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`The config file (${path}) is not valid: ${issues}`);
  }
  return result.data;
};

/**
 * Pick the mode from whichever credentials are present when none was named.
 * An explicit UNIFI_DRIVE_MODE always wins.
 *
 * An unrecognised mode is deliberately NOT a throw: the server comes up on the
 * inferred mode and unifi_drive_auth_status reports that the value was not
 * understood.
 */
const resolveMode = (
  env: NodeJS.ProcessEnv,
  file: FileConfig,
): { mode: Mode; source: Config["modeSource"] } => {
  const infer = (): Mode =>
    (trimmed(env.UNIFI_DRIVE_API_KEY) ?? file.apiKey) &&
    (trimmed(env.UNIFI_DRIVE_CONSOLE_ID) ?? file.consoleId)
      ? "cloud"
      : "local";

  const explicit = trimmed(env.UNIFI_DRIVE_MODE) ?? file.mode;
  if (explicit) {
    const resolved = normalizeMode(explicit);
    if (resolved) return { mode: resolved, source: "explicit" };
    return { mode: infer(), source: "invalid" };
  }
  const inferred = infer();
  return { mode: inferred, source: inferred === "cloud" ? "inferred" : "default" };
};

/**
 * Environment first, config file second, **per field** — not whole-source.
 * Docker and CI inject the environment and must keep working untouched, while a
 * one-off `UNIFI_DRIVE_ALLOW_WRITES=0` still has to override a file that says
 * `true`. Merging field by field is the only rule that gives both.
 */
export const loadConfig = (
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = resolveConfigPath(env),
): Config => {
  const issues: string[] = [];
  // An unreadable or invalid config file is reported, not thrown: a throw here
  // exits the process, which the client shows as a bare "Connection closed".
  let file: FileConfig = {};
  try {
    file = readConfigFile(configPath);
  } catch (err) {
    issues.push(`${message(err)} It was ignored; only the environment applies.`);
  }
  const { mode, source } = resolveMode(env, file);
  const host = trimmed(env.UNIFI_DRIVE_HOST) ?? file.host;
  let baseUrl: string | undefined;
  if (host) {
    try {
      baseUrl = normalizeBaseUrl(host);
    } catch {
      issues.push(
        `UNIFI_DRIVE_HOST "${host}" is not an address. Use an IP or host name with an optional ` +
          "port, e.g. 192.168.1.2 or unas.lan:8443 (an IPv6 address goes in brackets).",
      );
    }
  }
  const sessionFile =
    trimmed(env.UNIFI_DRIVE_SESSION_FILE) ?? file.sessionFile ?? resolveSessionPath(env);
  const trustFile = trimmed(env.UNIFI_DRIVE_TRUST_FILE) ?? file.trustFile ?? resolveTrustPath(env);

  const apiKey = trimmed(env.UNIFI_DRIVE_API_KEY) ?? file.apiKey;
  const consoleId = trimmed(env.UNIFI_DRIVE_CONSOLE_ID) ?? file.consoleId;
  const username = trimmed(env.UNIFI_DRIVE_USERNAME) ?? file.username;
  const password = trimmed(env.UNIFI_DRIVE_PASSWORD) ?? file.password;

  if (mode === "cloud") {
    if (apiKey && !consoleId) {
      issues.push(
        "UNIFI_DRIVE_CONSOLE_ID is not set, so cloud mode has no console to address. List " +
          'yours with: curl -H "X-API-KEY: $UNIFI_DRIVE_API_KEY" https://api.ui.com/v1/hosts',
      );
    }
    if (consoleId && !apiKey) {
      issues.push(
        "UNIFI_DRIVE_CONSOLE_ID is set but UNIFI_DRIVE_API_KEY is not. Create a key at " +
          "unifi.ui.com → Settings → API Keys.",
      );
    }
  } else {
    if (baseUrl && !username) {
      issues.push(
        "UNIFI_DRIVE_HOST is set but UNIFI_DRIVE_USERNAME is not. Local mode needs a UniFi OS " +
          "login on the UNAS itself.",
      );
    }
    if (username && !password) {
      issues.push("UNIFI_DRIVE_USERNAME is set but UNIFI_DRIVE_PASSWORD is not.");
    }
    if ((username ?? password) && !host) {
      issues.push("UNIFI_DRIVE_HOST is not set, so there is no console to reach.");
    }
    if (apiKey && !username) {
      issues.push(
        "UNIFI_DRIVE_API_KEY is set but local mode cannot use it: the private Drive API only " +
          "accepts a UniFi OS session. Set UNIFI_DRIVE_USERNAME and UNIFI_DRIVE_PASSWORD, or " +
          "use UNIFI_DRIVE_MODE=cloud with UNIFI_DRIVE_CONSOLE_ID.",
      );
    }
  }
  if (source === "invalid") {
    issues.push(
      `UNIFI_DRIVE_MODE was not recognised, so ${mode} mode was assumed. Valid values: ` +
        `${MODES.join(", ")}.`,
    );
  }

  const maxRetries = envNumber("UNIFI_DRIVE_MAX_RETRIES", MaxRetries, env, issues);

  return ConfigSchema.parse({
    mode,
    modeSource: source,
    issues,
    baseUrl,
    consoleId,
    apiKey,
    username,
    password,
    totp: trimmed(env.UNIFI_DRIVE_TOTP),
    verifyTls: envBool("UNIFI_DRIVE_VERIFY_TLS", env, issues) ?? file.verifyTls,
    trustFile: expandTilde(trustFile),
    fingerprint: trimmed(env.UNIFI_DRIVE_FINGERPRINT) ?? file.fingerprint,
    allowWrites: envBool("UNIFI_DRIVE_ALLOW_WRITES", env, issues) ?? file.allowWrites,
    sessionFile: expandTilde(sessionFile),
    maxRetries: maxRetries ?? file.maxRetries,
  });
};

/**
 * Read a numeric setting from the environment. A value that is not a number,
 * or is out of range, must never stop the server: it collects into `issues`
 * and the file or the default applies.
 */
const envNumber = (
  name: string,
  schema: z.ZodNumber,
  env: NodeJS.ProcessEnv,
  issues: string[],
): number | undefined => {
  const text = trimmed(env[name]);
  if (text === undefined) return undefined;
  const result = schema.safeParse(Number(text));
  if (result.success) return result.data;
  issues.push(
    `${name} is "${text}", which is not usable (${result.error.issues[0]?.message ?? "invalid"}). ` +
      "It was ignored.",
  );
  return undefined;
};

/**
 * The origin every request is built on. Cloud mode addresses the console
 * through the Site Manager connector, which forwards the console's whole
 * `/proxy/...` tree, so both modes share one client and one set of paths.
 */
export const consoleOrigin = (config: Config): string | undefined => {
  if (config.mode === "cloud") {
    return config.consoleId ? `${CLOUD_BASE}/${config.consoleId}` : undefined;
  }
  return config.baseUrl;
};

/** True once the server has everything it needs to reach a console. */
export const isConfigured = (config: Config): boolean =>
  config.mode === "cloud"
    ? Boolean(config.consoleId && config.apiKey)
    : Boolean(config.baseUrl && config.username && config.password);

/**
 * Returned by unifi_drive_auth_status and printed to stderr at startup. Prose
 * rather than a code, because this is the text someone acts on when nothing
 * works — and the server can no longer signal it by refusing to start.
 */
export const setupInstructions = (config: Config): string[] => {
  if (isConfigured(config)) return [];

  const modeNote =
    config.modeSource === "invalid"
      ? [
          `UNIFI_DRIVE_MODE was not recognised, so ${config.mode} mode was assumed. Valid ` +
            `values are: ${MODES.join(", ")}.`,
        ]
      : [];

  if (config.mode === "cloud") {
    return [
      ...modeNote,
      "Cloud mode reaches your UNAS through Ubiquiti's Site Manager connector, so it needs no " +
        "local account and no LAN access, and api.ui.com has a real certificate.",
      "Create an API key at https://unifi.ui.com → Settings → API Keys, and set it as " +
        "UNIFI_DRIVE_API_KEY.",
      'Find the console id with: curl -H "X-API-KEY: $UNIFI_DRIVE_API_KEY" ' +
        "https://api.ui.com/v1/hosts — then set UNIFI_DRIVE_CONSOLE_ID to the `id` of the UNAS " +
        "itself. A UNAS is its own console, separate from the gateway running Network.",
      "If a call comes back 403 'user cannot access host in the organization', the key is valid " +
        "but was issued in an organization that does not include that console.",
      "Set UNIFI_DRIVE_MODE=local instead to talk to the UNAS directly on your LAN.",
    ];
  }

  return [
    ...modeNote,
    "No UniFi Drive console is configured, so only unifi_drive_auth_status is registered.",
    "Set UNIFI_DRIVE_HOST to the address of the UNAS running Drive, e.g. 192.168.1.2 (https:// " +
      "is assumed, and a :port is preserved). That is the NAS itself, not your gateway: a UNAS " +
      "is its own UniFi OS console with its own accounts.",
    "Set UNIFI_DRIVE_USERNAME and UNIFI_DRIVE_PASSWORD to a login on that UNAS. An account " +
      "created on your gateway does not exist on the UNAS and will be refused.",
    "Create a dedicated LOCAL user for this rather than reusing your own: UniFi OS on the UNAS → " +
      "Admins & Users → Add Admin → Restrict to Local Access Only. A Ubiquiti cloud (SSO) " +
      "account may fail local login entirely.",
    "Writes stay off unless you set UNIFI_DRIVE_ALLOW_WRITES=1 — with writes off the mutating " +
      "tools are not registered at all, so they cannot be called.",
    "If the account has 2FA, pass a current code once via unifi_drive_auth_login; the session " +
      "is then cached and reused.",
    "Alternatively set UNIFI_DRIVE_MODE=cloud with UNIFI_DRIVE_API_KEY and " +
      "UNIFI_DRIVE_CONSOLE_ID: no local account, works off-LAN, no self-signed certificate.",
  ];
};
