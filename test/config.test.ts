import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  consoleOrigin,
  isConfigured,
  loadConfig,
  normalizeBaseUrl,
  setupInstructions,
} from "#/config";
import { toEpochSeconds } from "#/tools/util";

const NO_FILE = "/nonexistent/unifi-drive-config.json";

describe("normalizeBaseUrl", () => {
  it("assumes https for a bare host", () => {
    expect(normalizeBaseUrl("192.168.1.1")).toBe("https://192.168.1.1");
  });

  it("preserves an explicit port", () => {
    // Consoles are commonly reached on a non-443 port, and the normalizers in
    // mcp-keycloak and mcp-shopify both drop it.
    expect(normalizeBaseUrl("10.0.0.1:8443")).toBe("https://10.0.0.1:8443");
    expect(normalizeBaseUrl("https://unas.lan:8443/drive")).toBe("https://unas.lan:8443");
  });

  it("discards any pasted path", () => {
    expect(normalizeBaseUrl("https://unas.lan/drive/dashboard")).toBe("https://unas.lan");
    expect(normalizeBaseUrl("https://udm.lan/")).toBe("https://udm.lan");
  });

  it("forces https, so the session cookie never crosses cleartext", () => {
    expect(normalizeBaseUrl("http://192.168.1.1")).toBe("https://192.168.1.1");
  });
});

describe("loadConfig", () => {
  it("never throws when nothing is configured", () => {
    // An MCP server that exits at startup shows in the client as a bare
    // "Connection closed" with stderr swallowed.
    const config = loadConfig({}, NO_FILE);
    expect(isConfigured(config)).toBe(false);
    expect(config.allowWrites).toBe(false);
    expect(config.verifyTls).toBe(true);
  });

  it("defaults writes off and TLS verification ON", () => {
    const config = loadConfig(
      { UNIFI_DRIVE_HOST: "1.2.3.4", UNIFI_DRIVE_USERNAME: "u", UNIFI_DRIVE_PASSWORD: "p" },
      NO_FILE,
    );
    expect(config.allowWrites).toBe(false);
    // Verification is on by default and turning it off is an explicit act. A
    // console addressed by IP cannot pass it — the certificate has no IP SAN —
    // so an IP host is exactly the case that must fail loudly rather than
    // silently downgrade.
    expect(config.verifyTls).toBe(true);
    expect(isConfigured(config)).toBe(true);
  });

  it("reads the boolean spellings people actually type", () => {
    for (const value of ["1", "true", "yes", "on", "TRUE"]) {
      expect(loadConfig({ UNIFI_DRIVE_ALLOW_WRITES: value }, NO_FILE).allowWrites).toBe(true);
    }
    for (const value of ["0", "false", "no", "off"]) {
      expect(loadConfig({ UNIFI_DRIVE_ALLOW_WRITES: value }, NO_FILE).allowWrites).toBe(false);
    }
  });

  it("treats an empty env var as unset rather than empty", () => {
    expect(loadConfig({ UNIFI_DRIVE_HOST: "   " }, NO_FILE).baseUrl).toBeUndefined();
  });

  it("reports a half-configured install as an issue, and never throws", () => {
    // A throw from loadConfig exits the process, which the client shows as a
    // bare "Connection closed" with stderr swallowed — the one failure this
    // server exists to avoid. Incomplete config must be data, not an exception.
    const c = loadConfig({ UNIFI_DRIVE_HOST: "1.2.3.4" }, NO_FILE);
    expect(c.issues.join(" ")).toMatch(/UNIFI_DRIVE_USERNAME/);
    expect(isConfigured(c)).toBe(false);
  });

  it("never throws for any partial combination of credentials", () => {
    const partials: NodeJS.ProcessEnv[] = [
      { UNIFI_DRIVE_HOST: "1.2.3.4" },
      { UNIFI_DRIVE_USERNAME: "u" },
      { UNIFI_DRIVE_PASSWORD: "p" },
      { UNIFI_DRIVE_HOST: "1.2.3.4", UNIFI_DRIVE_USERNAME: "u" },
      { UNIFI_DRIVE_API_KEY: "k" },
      { UNIFI_DRIVE_CONSOLE_ID: "c" },
      { UNIFI_DRIVE_MODE: "cloud" },
      { UNIFI_DRIVE_MODE: "cloud", UNIFI_DRIVE_API_KEY: "k" },
      { UNIFI_DRIVE_MODE: "nonsense", UNIFI_DRIVE_HOST: "1.2.3.4" },
    ];
    for (const env of partials) {
      expect(() => loadConfig(env, NO_FILE), JSON.stringify(env)).not.toThrow();
    }
  });

  it("ignores an out-of-range number and reports it, rather than exiting", () => {
    // UNIFI_DRIVE_MAX_RETRIES=20 used to fail ConfigSchema.parse and exit
    // the process at startup.
    const env = { UNIFI_DRIVE_MAX_RETRIES: "20" };
    expect(() => loadConfig(env, NO_FILE)).not.toThrow();
    const c = loadConfig(env, NO_FILE);
    expect(c.maxRetries).toBe(3);
    expect(c.issues.join(" ")).toMatch(/UNIFI_DRIVE_MAX_RETRIES/);
  });

  it("reports a number that is not a number, rather than ignoring it silently", () => {
    const c = loadConfig({ UNIFI_DRIVE_MAX_RETRIES: "abc" }, NO_FILE);
    expect(c.maxRetries).toBe(3);
    expect(c.issues.join(" ")).toMatch(/UNIFI_DRIVE_MAX_RETRIES/);
  });

  it("still reads a valid number from the environment", () => {
    const c = loadConfig({ UNIFI_DRIVE_MAX_RETRIES: " 5 " }, NO_FILE);
    expect(c.maxRetries).toBe(5);
    expect(c.issues).toEqual([]);
  });

  it("names the API-key trap when a key is set in local mode", () => {
    const c = loadConfig({ UNIFI_DRIVE_HOST: "1.2.3.4", UNIFI_DRIVE_API_KEY: "k" }, NO_FILE);
    expect(c.mode).toBe("local");
    expect(c.issues.join(" ")).toMatch(/local mode cannot use it/);
  });

  it("names the local-account trap in the setup instructions", () => {
    const text = setupInstructions(loadConfig({}, NO_FILE)).join(" ");
    expect(text).toMatch(/Local Access Only/);
    // The mistake made while building this: reusing the gateway's account.
    expect(text).toMatch(/does not exist on the UNAS/);
  });
});

describe("modes", () => {
  const NONE = "/nonexistent/unifi-drive-config.json";

  it("defaults to local", () => {
    expect(loadConfig({}, NONE).mode).toBe("local");
  });

  it("infers cloud from an api key plus a console id", () => {
    // Nobody sets both of those for a local install, so requiring an explicit
    // UNIFI_DRIVE_MODE would only be a way to get it wrong.
    const c = loadConfig({ UNIFI_DRIVE_API_KEY: "k", UNIFI_DRIVE_CONSOLE_ID: "abc:1" }, NONE);
    expect(c.mode).toBe("cloud");
    expect(c.modeSource).toBe("inferred");
    expect(isConfigured(c)).toBe(true);
  });

  it("accepts the synonyms people actually type", () => {
    for (const v of ["cloud", "remote", "site-manager", "CLOUD"]) {
      expect(loadConfig({ UNIFI_DRIVE_MODE: v }, NONE).mode, v).toBe("cloud");
    }
    for (const v of ["local", "console", "unifios", "unifi-os", "lan"]) {
      expect(loadConfig({ UNIFI_DRIVE_MODE: v }, NONE).mode, v).toBe("local");
    }
  });

  it("does not exit on an unrecognised mode", () => {
    // Exiting over a typo is the exact failure this server exists to avoid —
    // the client would show only "Connection closed".
    const c = loadConfig({ UNIFI_DRIVE_MODE: "nonsense" }, NONE);
    expect(c.mode).toBe("local");
    expect(c.modeSource).toBe("invalid");
    expect(setupInstructions(c).join(" ")).toMatch(/not recognised/i);
  });

  it("builds the connector origin in cloud mode", () => {
    const c = loadConfig(
      { UNIFI_DRIVE_MODE: "cloud", UNIFI_DRIVE_API_KEY: "k", UNIFI_DRIVE_CONSOLE_ID: "C1:2" },
      NONE,
    );
    expect(consoleOrigin(c)).toBe("https://api.ui.com/v1/connector/consoles/C1:2");
  });

  it("uses the console origin in local mode", () => {
    const c = loadConfig(
      {
        UNIFI_DRIVE_HOST: "10.0.0.9:8443",
        UNIFI_DRIVE_USERNAME: "u",
        UNIFI_DRIVE_PASSWORD: "p",
      },
      NONE,
    );
    expect(consoleOrigin(c)).toBe("https://10.0.0.9:8443");
  });

  it("cloud mode needs no local account, and says so when half-set", () => {
    expect(isConfigured(loadConfig({ UNIFI_DRIVE_MODE: "cloud" }, NONE))).toBe(false);
    expect(
      loadConfig({ UNIFI_DRIVE_MODE: "cloud", UNIFI_DRIVE_API_KEY: "k" }, NONE).issues.join(" "),
    ).toMatch(/UNIFI_DRIVE_CONSOLE_ID/);
    expect(
      loadConfig({ UNIFI_DRIVE_MODE: "cloud", UNIFI_DRIVE_CONSOLE_ID: "c" }, NONE).issues.join(" "),
    ).toMatch(/UNIFI_DRIVE_API_KEY/);
  });

  it("cloud setup guidance names the 403 org trap", () => {
    // Verified against a live account: a key valid for /v1/hosts still gets
    // 403 "user cannot access host in the organization" for a console outside
    // its org, which reads nothing like a credentials problem.
    const text = setupInstructions(loadConfig({ UNIFI_DRIVE_MODE: "cloud" }, NONE)).join(" ");
    expect(text).toMatch(/organization/i);
    expect(text).toMatch(/api\.ui\.com\/v1\/hosts/);
  });
});

describe("toEpochSeconds", () => {
  const now = Date.parse("2026-11-28T12:00:00Z");

  it("returns Unix SECONDS, which is what Drive takes", () => {
    expect(toEpochSeconds("2026-11-28T12:00:00Z", now)).toBe(now / 1000);
    expect(toEpochSeconds("now", now)).toBe(now / 1000);
  });

  it("accepts relative expressions, with or without 'ago'", () => {
    expect(toEpochSeconds("24h", now)).toBe(now / 1000 - 86_400);
    expect(toEpochSeconds("7d ago", now)).toBe(now / 1000 - 7 * 86_400);
    expect(toEpochSeconds("30m", now)).toBe(now / 1000 - 1800);
  });

  it("tells seconds from milliseconds by size, so a JS timestamp still works", () => {
    // A millisecond value passed straight through would be a date in the year
    // 58000, matching nothing — the silent empty answer this guards against.
    expect(toEpochSeconds("1795800000", now)).toBe(1_795_800_000);
    expect(toEpochSeconds("1795800000000", now)).toBe(1_795_800_000);
  });

  it("explains an unparseable value", () => {
    expect(() => toEpochSeconds("last tuesday", now)).toThrow(/ISO 8601/);
  });
});

describe("loadConfig never exits on a bad value", () => {
  it("reports a host that is not an address instead of throwing", () => {
    const c = loadConfig(
      { UNIFI_DRIVE_HOST: "unas lan", UNIFI_DRIVE_USERNAME: "u", UNIFI_DRIVE_PASSWORD: "p" },
      NO_FILE,
    );
    expect(c.baseUrl).toBeUndefined();
    expect(isConfigured(c)).toBe(false);
    expect(c.issues.join(" ")).toMatch(/is not an address/);
  });

  it("reports a malformed config file instead of throwing", () => {
    const dir = mkdtempSync(join(tmpdir(), "unifi-drive-config-"));
    const path = join(dir, "config.json");
    writeFileSync(path, "{ not json", { mode: 0o600 });
    const c = loadConfig({}, path);
    expect(c.issues.join(" ")).toMatch(/not valid JSON/);
  });

  it("accepts the same mode synonyms in the file as in the environment", () => {
    const dir = mkdtempSync(join(tmpdir(), "unifi-drive-config-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ mode: "console" }), { mode: 0o600 });
    const c = loadConfig({}, path);
    expect(c.mode).toBe("local");
    expect(c.issues).toEqual([]);
  });

  it("keeps TLS verification ON for a value it cannot read, and says so", () => {
    // `enabled` used to parse as false, switching certificate checks off.
    const c = loadConfig({ UNIFI_DRIVE_VERIFY_TLS: "enabled" }, NO_FILE);
    expect(c.verifyTls).toBe(true);
    expect(c.issues.join(" ")).toMatch(/UNIFI_DRIVE_VERIFY_TLS .* neither true nor false/);
    expect(loadConfig({ UNIFI_DRIVE_VERIFY_TLS: "off" }, NO_FILE).verifyTls).toBe(false);
  });
});

describe("toEpochSeconds and short numbers", () => {
  it("reads a bare year as a year, not as 1970", () => {
    expect(toEpochSeconds("2026")).toBe(Date.parse("2026") / 1000);
  });
});
