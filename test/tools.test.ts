import { beforeAll, describe, expect, it } from "vitest";

import {
  baseConfig,
  callJson,
  calledInit,
  calledUrl,
  connect,
  fixture,
  routedFetch,
} from "#test/helpers";

const READ_TOOLS = [
  "unifi_drive_auth_login",
  "unifi_drive_auth_logout",
  "unifi_drive_auth_status",
  "unifi_drive_get_io_stats",
  "unifi_drive_get_storage",
  "unifi_drive_get_system",
  "unifi_drive_health_check",
  "unifi_drive_list_backups",
  "unifi_drive_list_drives",
  "unifi_drive_list_logs",
  "unifi_drive_list_services",
  "unifi_drive_list_snapshots",
  "unifi_drive_list_users",
  "unifi_drive_request",
];

const WRITE_TOOLS = [
  "unifi_drive_create_snapshot",
  "unifi_drive_delete_snapshot",
  "unifi_drive_run_backup_task",
  "unifi_drive_run_smart_test",
  "unifi_drive_set_fan_mode",
];

/** The console as captured: every route a read tool touches. */
const LIVE_ROUTES = {
  "v2/systems/device-info": fixture("device-info"),
  "v1/systems/info": fixture("systems-info"),
  "v2/systems/fan-control": fixture("fan-control"),
  "v2/storage": fixture("storage"),
  "v2/storage/usage": fixture("storage-usage"),
  "v2/drives": fixture("drives"),
  "v1/systems/snapshot": fixture("systems-snapshot"),
  "v1/snapshots/shared/Shared_Drive": fixture("snapshots-shared"),
  "v1/remote-backup/tasks": {
    err: null,
    type: "collection",
    data: [],
    offset: 0,
    limit: 0,
    total: 0,
  },
  "v1/remote-backup/accounts": {
    err: null,
    type: "collection",
    data: [],
    offset: 0,
    limit: 0,
    total: 0,
  },
  "v2/m365-backup/tasks": { tasks: [] },
  "v2/m365-backup/tenants": { tenants: [] },
  "v2/systems/logs": fixture("logs"),
  "v2/systems/log-definitions": fixture("log-definitions"),
  "v2/instant-support-issues": { issues: [] },
  "v1/systems/storage-io-stats": fixture("storage-io-stats"),
  "v2/systems/disk-stats": fixture("disk-stats"),
  "v2/systems/network-io": { receiveKBPS: 31.87, transmitKBPS: 17.57, timestamp: "x" },
  "v1/users": fixture("users"),
  "v1/groups": fixture("groups"),
  "/api/system": { controllers: [{ type: "controller", name: "drive", updateAvailable: "4.6.4" }] },
};

/** A fetch answering as the captured console. */
const live = (): typeof fetch => routedFetch(LIVE_ROUTES) as unknown as typeof fetch;

const toolNames = async (config = baseConfig): Promise<string[]> => {
  const client = await connect(config);
  return (await client.listTools()).tools.map((t) => t.name).toSorted();
};

describe("tool registration", () => {
  let readOnly: string[];
  let withWrites: string[];

  beforeAll(async () => {
    readOnly = await toolNames();
    withWrites = await toolNames({ ...baseConfig, allowWrites: true });
  });

  // toEqual, so adding a tool is always a deliberate act with a visible diff.
  it("registers exactly the read tools when writes are disabled", () => {
    expect(readOnly).toEqual(READ_TOOLS.toSorted());
  });

  it("registers the reads plus the writes when writes are enabled", () => {
    expect(withWrites).toEqual([...READ_TOOLS, ...WRITE_TOOLS].toSorted());
  });

  it("registers only auth_status when nothing is configured", async () => {
    // The state a first-time user lands in. The server must still connect:
    // exiting shows in the client as a bare "Connection closed".
    expect(
      await toolNames({
        ...baseConfig,
        baseUrl: undefined,
        username: undefined,
        password: undefined,
      }),
    ).toEqual(["unifi_drive_auth_status"]);
  });

  it("drops the login tools in cloud mode, where there is no session", async () => {
    const names = await toolNames({
      ...baseConfig,
      mode: "cloud",
      baseUrl: undefined,
      apiKey: "k",
      consoleId: "c",
    });
    expect(names).not.toContain("unifi_drive_auth_login");
    expect(names).toContain("unifi_drive_health_check");
  });
});

describe("tool contracts", () => {
  let tools: Awaited<ReturnType<Awaited<ReturnType<typeof connect>>["listTools"]>>["tools"];

  beforeAll(async () => {
    tools = (await (await connect({ ...baseConfig, allowWrites: true })).listTools()).tools;
  });

  it("gives every tool a title that names the service", () => {
    for (const t of tools) expect(t.title, t.name).toMatch(/^UniFi Drive: /);
  });

  it("describes every input field", () => {
    for (const t of tools) {
      const props = (t.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      for (const [key, prop] of Object.entries(props)) {
        expect(prop.description, `${t.name}.${key}`).toBeTruthy();
      }
    }
  });

  it("annotates every tool, and marks every write as such", () => {
    for (const t of tools) {
      expect(t.annotations, t.name).toBeDefined();
      if (WRITE_TOOLS.includes(t.name)) expect(t.annotations?.readOnlyHint, t.name).toBe(false);
    }
  });

  it("requires confirm on every write tool", () => {
    for (const t of tools.filter((x) => WRITE_TOOLS.includes(x.name))) {
      expect(t.inputSchema.required, t.name).toContain("confirm");
    }
  });
});

describe("read tools against the captured console", () => {
  it("health_check reports the full pool, the stalled snapshots and what is using the space", async () => {
    const client = await connect(baseConfig, routedFetch(LIVE_ROUTES) as unknown as typeof fetch);
    const { data, isError } = await callJson(client, "unifi_drive_health_check");
    expect(isError).toBe(false);
    expect(data.status).toBe("critical");
    const messages = (data.findings as { severity: string; message: string }[]).map(
      (f) => f.message,
    );
    expect(messages[0]).toMatch(/Storage pool 1 is full: 524 KB free of 7\.99 TB/);
    expect(messages.join("\n")).toMatch(/Scheduled snapshots of Shared_Drive are paused/);
    expect(messages.join("\n")).toMatch(/Drive 4\.6\.4 is available/);
    expect((data.pool as { largestDrives: { name: string }[] }).largestDrives[0]?.name).toBe(
      "Shared_Drive",
    );
    // Six nightly failures in the fixture collapse to one line with a count.
    const events = data.recentHighSeverityEvents as { event: string; occurrences?: number }[];
    expect(
      events.find((e) => e.event === "SnapshotCreationFailedInsufficientStorage")?.occurrences,
    ).toBe(6);
  });

  it("list_drives renders GB quotas as sizes and only flags pauses on scheduled drives", async () => {
    const client = await connect(baseConfig, routedFetch(LIVE_ROUTES) as unknown as typeof fetch);
    const { data } = await callJson(client, "unifi_drive_list_drives");
    const drives = data.drives as (Record<string, unknown> & {
      snapshots?: Record<string, unknown>;
    })[];
    const pub = drives.find((d) => d.name === "Public")!;
    expect(pub.quota).toBe("128 GB");
    expect(pub.snapshots?.paused).toBeUndefined();
    const shared = drives.find((d) => d.name === "Shared_Drive")!;
    expect(shared.quota).toBe("unlimited");
    expect(shared.snapshots?.schedule).toBe("daily at 0:00");
    expect(String(shared.snapshots?.paused)).toMatch(/under 10% free/);
  });

  it("list_snapshots resolves a drive name case-insensitively and addresses it by name", async () => {
    const fetch = routedFetch(LIVE_ROUTES);
    const client = await connect(baseConfig, fetch as unknown as typeof globalThis.fetch);
    const { data } = await callJson(client, "unifi_drive_list_snapshots", {
      drive: "shared_drive",
      limit: 2,
    });
    expect(data.drive).toBe("Shared_Drive");
    expect(data.total).toBe(3);
    expect((data.snapshots as unknown[]).length).toBe(2);
    expect(fetch.mock.calls.map((c) => String(c[0]))).toContain(
      "https://192.168.1.2/proxy/drive/api/v1/snapshots/shared/Shared_Drive",
    );
  });

  it("list_snapshots names the drives that exist when none matches", async () => {
    const client = await connect(baseConfig, routedFetch(LIVE_ROUTES) as unknown as typeof fetch);
    const { data, isError } = await callJson(client, "unifi_drive_list_snapshots", {
      drive: "Photos",
    });
    expect(isError).toBe(true);
    expect(data.error).toMatch(/Drives on this UNAS: Public, Shared_Drive, adoe/);
  });

  it("list_logs renders messages and excludes sign-ins unless asked", async () => {
    const fetch = routedFetch(LIVE_ROUTES);
    const client = await connect(baseConfig, fetch as unknown as typeof globalThis.fetch);
    const { data } = await callJson(client, "unifi_drive_list_logs", { limit: 5, since: "7d" });
    const logs = data.logs as { message: string }[];
    expect(logs[0]?.message).toBe(
      "A scheduled snapshot for Shared_Drive was skipped due to insufficient storage space.",
    );
    const url = new URL(calledUrl(fetch, fetch.mock.calls.length - 1));
    expect(url.searchParams.get("types")?.split(",")).not.toContain("userAccess");
    expect(Number(url.searchParams.get("after"))).toBeLessThan(Date.now() / 1000);
    expect(data.excluded).toEqual(["userAccess", "fileActivity"]);
  });

  it("list_logs passes explicit categories through, sign-ins included", async () => {
    const fetch = routedFetch(LIVE_ROUTES);
    const client = await connect(baseConfig, fetch as unknown as typeof globalThis.fetch);
    await callJson(client, "unifi_drive_list_logs", { categories: ["activity"] });
    const url = new URL(calledUrl(fetch, fetch.mock.calls.length - 1));
    expect(url.searchParams.get("types")).toBe("userAccess,userAndDriveManagement,fileActivity");
  });

  it("get_io_stats asks for a window the console accepts and omits empty series", async () => {
    const fetch = routedFetch(LIVE_ROUTES);
    const client = await connect(baseConfig, fetch as unknown as typeof globalThis.fetch);
    const { data } = await callJson(client, "unifi_drive_get_io_stats", { window: "24h" });
    const io = new URL(
      fetch.mock.calls.map((c) => String(c[0])).find((u) => u.includes("storage-io-stats"))!,
    );
    expect(io.searchParams.get("interval")).toBe("900");
    const pool = data.pool as Record<string, unknown>;
    expect(pool.writeKBps).toMatchObject({ samples: 96 });
    // IOPS series are empty on Drive 4.4: absent, not a row of zeros.
    expect(pool.readIOPS).toBeUndefined();
    expect((data.disks as { kind: string }[]).map((d) => d.kind)).toEqual([
      "bay",
      "bay",
      "cache",
      "cache",
    ]);
  });

  it("list_users joins groups and personal drive usage", async () => {
    const client = await connect(baseConfig, routedFetch(LIVE_ROUTES) as unknown as typeof fetch);
    const { data } = await callJson(client, "unifi_drive_list_users");
    const alex = (data.users as Record<string, unknown>[]).find((u) => u.username === "adoe")!;
    expect(alex.personalDrive).toBe("1.18 TB");
    expect(alex.groups).toEqual(["Drive Manager"]);
  });
});

describe("write tools", () => {
  it("create_snapshot POSTs to the shared drive by name", async () => {
    const fetch = routedFetch({
      ...LIVE_ROUTES,
      "v1/snapshots/shared/Shared_Drive": { err: null, type: "single", data: null },
    });
    const client = await connect(
      { ...baseConfig, allowWrites: true },
      fetch as unknown as typeof globalThis.fetch,
    );
    const { isError } = await callJson(client, "unifi_drive_create_snapshot", {
      drive: "Shared_Drive",
      description: "before cleanup",
      confirm: true,
    });
    expect(isError).toBe(false);
    const n = fetch.mock.calls.length - 1;
    expect(calledUrl(fetch, n)).toBe(
      "https://192.168.1.2/proxy/drive/api/v1/snapshots/shared/Shared_Drive",
    );
    const init = calledInit<{ method: string; body: string }>(fetch, n);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ description: "before cleanup", locked: false });
  });

  it("refuses snapshot writes on a personal drive, saying why", async () => {
    const client = await connect(
      { ...baseConfig, allowWrites: true },
      routedFetch(LIVE_ROUTES) as unknown as typeof fetch,
    );
    const { data, isError } = await callJson(client, "unifi_drive_delete_snapshot", {
      drive: "adoe",
      snapshot_id: "x",
      confirm: true,
    });
    expect(isError).toBe(true);
    expect(data.error).toMatch(/personal drive/);
  });

  it("set_fan_mode PUTs the profile the web app sends", async () => {
    const fetch = routedFetch(LIVE_ROUTES);
    const client = await connect(
      { ...baseConfig, allowWrites: true },
      fetch as unknown as typeof globalThis.fetch,
    );
    await callJson(client, "unifi_drive_set_fan_mode", { mode: "quiet", confirm: true });
    const init = calledInit<{ method: string; body: string }>(fetch, 0);
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({ profile: "quiet" });
  });
});

describe("request escape hatch", () => {
  it("refuses absolute URLs and parent segments", async () => {
    const client = await connect(baseConfig, routedFetch(LIVE_ROUTES) as unknown as typeof fetch);
    for (const path of ["https://evil.example/x", "v1/../../api/auth/login"]) {
      const { isError } = await callJson(client, "unifi_drive_request", { path });
      expect(isError, path).toBe(true);
    }
  });

  it("offers GET only when writes are off", async () => {
    const client = await connect(baseConfig);
    const tool = (await client.listTools()).tools.find((t) => t.name === "unifi_drive_request")!;
    const method = (tool.inputSchema.properties as Record<string, { enum?: string[] }>).method;
    expect(method?.enum).toEqual(["GET"]);
  });
});

describe("review regressions", () => {
  it("health_check does not call an unreadable backup list 'no backup configured'", async () => {
    // A 403 on the task list once produced that finding next to a note saying
    // the backups could not be read.
    const { "v1/remote-backup/tasks": _, ...routes } = LIVE_ROUTES;
    const client = await connect(baseConfig, routedFetch(routes) as unknown as typeof fetch);
    const { data } = await callJson(client, "unifi_drive_health_check");
    const messages = (data.findings as { message: string }[]).map((f) => f.message).join("\n");
    expect(messages).not.toMatch(/No remote backup task is configured/);
    expect(data.note).toMatch(/remote backups/);
  });

  it("health_check survives losing the storage endpoint and says what is missing", async () => {
    const { "v2/storage": _, ...routes } = LIVE_ROUTES;
    const client = await connect(baseConfig, routedFetch(routes) as unknown as typeof fetch);
    const { data, isError } = await callJson(client, "unifi_drive_health_check");
    expect(isError).toBe(false);
    expect(data.note).toMatch(/storage pools and disks/);
  });

  it("get_system reports versions, the pending update and memory in real units", async () => {
    const client = await connect(baseConfig, live());
    const { data } = await callJson(client, "unifi_drive_get_system");
    expect(data).toMatchObject({
      model: "UNASPRO4",
      drive: "4.4.31",
      driveUpdateAvailable: "4.6.4",
    });
    expect((data.memory as { total: string }).total).toBe("8.46 GB");
  });

  it("list_services reports share links whether or not the body is enveloped", async () => {
    for (const sharing of [
      { enabled: true },
      { err: null, type: "single", data: { enabled: true } },
    ]) {
      const client = await connect(
        baseConfig,
        routedFetch({ ...LIVE_ROUTES, "v1/file-sharing/info": sharing }) as unknown as typeof fetch,
      );
      const { data } = await callJson(client, "unifi_drive_list_services");
      expect(data.shareLinks, JSON.stringify(sharing)).toBe(true);
    }
  });

  it("the request tool refuses an encoded escape from the Drive API", async () => {
    const fetch = routedFetch(LIVE_ROUTES);
    const client = await connect(baseConfig, fetch as unknown as typeof globalThis.fetch);
    const { isError, data } = await callJson(client, "unifi_drive_request", {
      path: "%2e%2e/%2e%2e/%2e%2e/api/users",
    });
    expect(isError).toBe(true);
    expect(data.error).toMatch(/resolves outside/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("list_snapshots says what a 404 on a personal drive means", async () => {
    const client = await connect(baseConfig, live());
    const { data } = await callJson(client, "unifi_drive_list_snapshots", { drive: "Alex Doe" });
    expect(data).toMatchObject({ drive: "adoe", type: "personal", total: 0 });
    expect(data.note).toMatch(/404/);
  });

  it("list_logs offers a cursor only after a full page", async () => {
    const client = await connect(baseConfig, live());
    expect(
      (await callJson(client, "unifi_drive_list_logs", { limit: 7 })).data.nextCursor,
    ).toBeDefined();
    expect(
      (await callJson(client, "unifi_drive_list_logs", { limit: 50 })).data.nextCursor,
    ).toBeUndefined();
  });

  it("delete_snapshot DELETEs by drive name and snapshot id", async () => {
    const fetch = routedFetch({
      ...LIVE_ROUTES,
      "v1/snapshots/shared/Shared_Drive/abc": { err: null, type: "single", data: null },
    });
    const client = await connect(
      { ...baseConfig, allowWrites: true },
      fetch as unknown as typeof globalThis.fetch,
    );
    const { isError } = await callJson(client, "unifi_drive_delete_snapshot", {
      drive: "Shared_Drive",
      snapshot_id: "abc",
      confirm: true,
    });
    expect(isError).toBe(false);
    const n = fetch.mock.calls.length - 1;
    expect(calledUrl(fetch, n)).toBe(
      "https://192.168.1.2/proxy/drive/api/v1/snapshots/shared/Shared_Drive/abc",
    );
    expect(calledInit<{ method: string }>(fetch, n).method).toBe("DELETE");
  });

  it("run_smart_test targets the right slot family and refuses '..' as a slot", async () => {
    const fetch = routedFetch({ "v2/storage/cache-slots/1/smart-tests": {} });
    const client = await connect(
      { ...baseConfig, allowWrites: true },
      fetch as unknown as typeof globalThis.fetch,
    );
    await callJson(client, "unifi_drive_run_smart_test", { slot: "1", cache: true, confirm: true });
    expect(calledUrl(fetch)).toBe(
      "https://192.168.1.2/proxy/drive/api/v2/storage/cache-slots/1/smart-tests",
    );
    const bad = await callJson(client, "unifi_drive_run_smart_test", { slot: "..", confirm: true });
    expect(bad.isError).toBe(true);
  });

  it("the request tool refuses a write method at runtime when writes are off", async () => {
    const client = await connect(baseConfig, live());
    const res = await client.callTool({
      name: "unifi_drive_request",
      arguments: { path: "v2/systems/fan-control", method: "PUT" },
    });
    expect(res.isError).toBe(true);
  });
});
