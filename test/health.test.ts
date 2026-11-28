import { describe, expect, it } from "vitest";

import { backupFindings, overallStatus, snapshotFindings, storageFindings } from "#/client/health";
import {
  formatBytes,
  quotaBytes,
  summarizeLog,
  summarizeStorage,
  type PoolUsage,
} from "#/client/shape";
import { fixture } from "#test/helpers";

type Raw = Record<string, unknown>;

const storage = fixture("storage");
const usage = fixture<Record<string, PoolUsage>>("storage-usage");

/** A deep copy with one disk or pool field changed. */
const withDisk = (slot: string, patch: Raw): Raw => {
  const copy = structuredClone(storage) as { disks: Raw[] };
  copy.disks = copy.disks.map((d) => (d.slotId === slot ? { ...d, ...patch } : d));
  return copy;
};

describe("storageFindings on the captured pool", () => {
  const findings = storageFindings(storage, usage);

  it("calls a pool with 524 KB free full, and critical", () => {
    expect(findings[0]).toMatchObject({ severity: "critical", area: "pool" });
    expect(findings[0]?.message).toMatch(/524 KB free of 7\.99 TB/);
  });

  it("reads a RAID 1 pool targeting RAID 6 as a plan, not a migration", () => {
    // The web app shows "Current / Target RAID: RAID 1 / RAID 6", which reads
    // like a migration in flight. Progress is 0 and two bays are empty.
    const raid = findings.find((f) => f.area === "raid");
    expect(raid?.severity).toBe("info");
    expect(raid?.message).toMatch(/runs raid1 on 2 disk\(s\); raid6 is its target/);
    expect(raid?.message).toMatch(/2 bay\(s\) empty, each new disk at least 8\.00 TB/);
    expect(raid?.message).toMatch(/Nothing is migrating now/);
  });

  it("reports nothing about two healthy disks", () => {
    expect(findings.filter((f) => f.area === "disk")).toEqual([]);
  });

  it("flags a disk with bad sectors, a hot one, and one at risk", () => {
    expect(
      storageFindings(withDisk("1", { badSectorCount: 3 }), usage)
        .map((f) => f.message)
        .join(),
    ).toMatch(/Bay 1 .* 3 bad/);
    expect(
      storageFindings(withDisk("2", { temperature: 58 }), usage)
        .map((f) => f.message)
        .join(),
    ).toMatch(/Bay 2 .* 58°C/);
    expect(
      storageFindings(withDisk("1", { riskReasons: ["reallocatedSectors"] }), usage)
        .filter((f) => f.area === "disk")
        .map((f) => f.severity),
    ).toEqual(["warning"]);
  });

  it("calls lost redundancy critical", () => {
    const degraded = structuredClone(storage) as { pools: { raidGroups: Raw[] }[] };
    degraded.pools[0]!.raidGroups[0]!.currentProtection = 0;
    expect(storageFindings(degraded, usage).find((f) => f.area === "raid")?.severity).toBe(
      "critical",
    );
  });

  it("warns, rather than alarms, between 1% and 10% free", () => {
    const id = Object.keys(usage)[0]!;
    const roomy = { [id]: { ...usage[id], available: 0.05 * usage[id]!.capacity! } };
    expect(storageFindings(storage, roomy).find((f) => f.area === "pool")?.severity).toBe(
      "warning",
    );
  });
});

describe("snapshotFindings", () => {
  const now = Date.parse("2026-11-28T18:00:00+01:00");

  it("reports a scheduled drive whose snapshots stopped, with how long ago", () => {
    const f = snapshotFindings(fixture("systems-snapshot").data as Raw, now);
    expect(f).toHaveLength(1);
    expect(f[0]?.message).toMatch(
      /Scheduled snapshots of Shared_Drive are paused: the storage pool has under 10% free/,
    );
    expect(f[0]?.message).toMatch(/34 day\(s\) old/);
  });

  it("stays quiet about drives that were never scheduled", () => {
    const f = snapshotFindings(fixture("systems-snapshot").data as Raw, now);
    expect(f.map((x) => x.message).join()).not.toMatch(/Public|adoe/);
  });
});

describe("backupFindings", () => {
  it("says plainly when nothing leaves the device", () => {
    const f = backupFindings([], [], [{ id: "d" }]);
    expect(f[0]).toMatchObject({ severity: "info", area: "backups" });
  });

  it("warns on a task whose last run failed", () => {
    const f = backupFindings([{ name: "B2 nightly", lastTaskRun: { status: "failed" } }], [], []);
    expect(f[0]).toMatchObject({ severity: "warning" });
    expect(f[0]?.message).toMatch(/B2 nightly/);
  });
});

describe("overallStatus", () => {
  it("takes the worst severity", () => {
    expect(overallStatus([{ severity: "info", area: "x", message: "" }])).toBe("ok");
    expect(overallStatus(storageFindings(storage, usage))).toBe("critical");
  });
});

describe("shaping", () => {
  it("renders sizes in decimal units, as the web app does", () => {
    expect(formatBytes(7_992_829_280_256)).toBe("7.99 TB");
    expect(formatBytes(524_288)).toBe("524 KB");
    expect(formatBytes(1_178_665_484_288)).toBe("1.18 TB");
  });

  it("reads quotas as gigabytes, and -1 as unlimited", () => {
    expect(quotaBytes(128)).toBe(128_000_000_000);
    expect(quotaBytes(-1)).toBeUndefined();
  });

  it("breaks pool usage down the way the dashboard does", () => {
    const s = summarizeStorage(storage, usage) as {
      pools: { breakdown: Raw }[];
      emptyBays: string[];
    };
    expect(s.pools[0]?.breakdown).toEqual({
      personalDrives: "1.18 TB",
      sharedDrives: "6.81 TB",
      m365Backup: "197 KB",
      systemAndOther: "2.01 GB",
    });
    expect(s.emptyBays).toEqual(["3", "4"]);
  });

  it("renders a log entry from its template, and falls back to its data without one", () => {
    const defs = fixture("log-definitions");
    const log = (fixture("logs").logs as Raw[])[0]!;
    const parsed = {
      events: defs.events as Record<string, { title?: string; description?: string }>,
      types: {},
      categoryTypes: {},
    };
    expect(summarizeLog(log, parsed).message).toMatch(/snapshot for Shared_Drive was skipped/);
    expect(summarizeLog(log, undefined)).toMatchObject({ data: { drive: "Shared_Drive" } });
  });
});
