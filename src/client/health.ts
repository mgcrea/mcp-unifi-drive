import {
  arr,
  describePauseReason,
  formatBytes,
  num,
  obj,
  str,
  type PoolUsage,
} from "#/client/shape";

/**
 * The health check's judgement, kept pure so every rule can be tested against
 * a fixture rather than a console.
 *
 * Severity means what someone should do about it: `critical` is losing data or
 * about to stop accepting it, `warning` is protection that has quietly lapsed,
 * `info` is worth knowing and needs no action.
 */
export type Severity = "critical" | "warning" | "info";

export type Finding = { severity: Severity; area: string; message: string };

type Raw = Record<string, unknown>;

/** Above this a disk is running hot. Drive itself does not publish a threshold. */
const DISK_TEMP_WARN_C = 55;
/** The share of free space below which Drive pauses every snapshot schedule. */
const SNAPSHOT_FREE_FLOOR = 0.1;

const daysSince = (iso: string | undefined, now: number): number | undefined => {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : Math.floor((now - t) / 86_400_000);
};

export const storageFindings = (storage: Raw, usage: Record<string, PoolUsage>): Finding[] => {
  const out: Finding[] = [];
  const disks = arr(storage.disks);

  for (const pool of arr(storage.pools)) {
    const id = str(pool.id) ?? "";
    const label = `Storage pool ${num(pool.number) ?? id}`;
    const u = usage[id] ?? {};
    const capacity = num(u.capacity) ?? num(pool.capacity);
    const used = num(u.used) ?? num(pool.usage);
    const free =
      num(u.available) ??
      (capacity !== undefined && used !== undefined ? capacity - used : undefined);

    const status = str(pool.status);
    if (status && status !== "fullyOperational") {
      out.push({ severity: "critical", area: "pool", message: `${label} status is ${status}.` });
    }

    if (capacity && free !== undefined) {
      const freeShare = free / capacity;
      if (freeShare < 0.01) {
        out.push({
          severity: "critical",
          area: "pool",
          message:
            `${label} is full: ${formatBytes(free)} free of ${formatBytes(capacity)}. Writes will ` +
            `fail as the last of it goes, and snapshots stay paused until at least 10% is free.`,
        });
      } else if (freeShare < SNAPSHOT_FREE_FLOOR) {
        out.push({
          severity: "warning",
          area: "pool",
          message:
            `${label} has ${formatBytes(free)} free (${(freeShare * 100).toFixed(1)}%). Below 10% ` +
            `free, Drive pauses every snapshot schedule.`,
        });
      }
    }

    for (const g of arr(pool.raidGroups)) {
      const current = str(g.currentLevel);
      const target = str(g.configLevel);
      const progress = num(g.progress) ?? 0;
      const protection = num(g.currentProtection);
      const expected = num(g.expectedProtection);
      if (protection !== undefined && expected !== undefined && protection < expected) {
        out.push({
          severity: "critical",
          area: "raid",
          message:
            `${label} is degraded: it tolerates ${protection} disk failure(s) where it should ` +
            `tolerate ${expected}.`,
        });
      }
      if (progress > 0) {
        out.push({
          severity: "info",
          area: "raid",
          message: `${label} is migrating ${current} → ${target}: ${progress}% done.`,
        });
      } else if (current && target && current !== target) {
        // The pool was set up to grow into `target` as disks are added; until
        // then it runs `current`. This is a plan, not a fault, and the web
        // app's "Current / Target RAID" line reads like a migration in flight
        // when nothing is moving.
        const members = disks.filter((d) => str(d.poolId) === id).length;
        const empty = disks.filter((d) => str(d.state) === "empty").length;
        const size = formatBytes(num(g.recommendedDiskSize));
        const hints = [
          empty > 0 ? `${empty} bay(s) empty` : undefined,
          size ? `each new disk at least ${size}` : undefined,
        ].filter(Boolean);
        out.push({
          severity: "info",
          area: "raid",
          message:
            `${label} runs ${current} on ${members} disk(s); ${target} is its target level, ` +
            `reached by adding disks${hints.length > 0 ? ` (${hints.join(", ")})` : ""}. ` +
            `Nothing is migrating now.`,
        });
      }
    }

    const cache = obj(pool.cache);
    const cacheStatus = str(cache.status);
    if (cacheStatus && cacheStatus !== "fullyOperational") {
      out.push({
        severity: "warning",
        area: "cache",
        message: `${label}'s SSD cache status is ${cacheStatus}.`,
      });
    }

    const scrub = obj(pool.dataScrubbing);
    if (obj(scrub.schedule).enabled !== true) {
      out.push({
        severity: "info",
        area: "scrubbing",
        message:
          `${label} has no data scrubbing schedule. Scrubbing reads every block to catch silent ` +
          `corruption before a second disk failure makes it unrecoverable.`,
      });
    }
  }

  const bays = [
    ...disks.map((d) => ({ d, where: `Bay ${str(d.slotId)}` })),
    ...arr(storage.cacheSlots).map((d) => ({ d, where: `Cache slot ${str(d.slotId)}` })),
  ];
  for (const { d, where } of bays) {
    const state = str(d.state);
    if (state === "empty") continue;
    const model = str(d.model) ?? "disk";
    if (state && state !== "optimal") {
      out.push({ severity: "critical", area: "disk", message: `${where} (${model}) is ${state}.` });
    }
    const risks = Array.isArray(d.riskReasons) ? d.riskReasons : [];
    if (risks.length > 0) {
      out.push({
        severity: "warning",
        area: "disk",
        message: `${where} (${model}) is flagged at risk: ${risks.map(String).join(", ")}.`,
      });
    }
    const bad = num(d.badSectorCount) ?? 0;
    const unc = num(d.uncorrectableSectorCount) ?? 0;
    if (bad > 0 || unc > 0) {
      out.push({
        severity: "warning",
        area: "disk",
        message: `${where} (${model}) reports ${bad} bad and ${unc} uncorrectable sector(s).`,
      });
    }
    const temp = num(d.temperature);
    if (temp !== undefined && temp >= DISK_TEMP_WARN_C) {
      out.push({
        severity: "warning",
        area: "disk",
        message: `${where} (${model}) is at ${temp}°C.`,
      });
    }
    const life = num(d.lifeSpan);
    if (life !== undefined && life < 20) {
      out.push({
        severity: "warning",
        area: "disk",
        message: `${where} (${model}) has ${life}% of its rated endurance left.`,
      });
    }
  }
  return out;
};

/**
 * Snapshot schedules that are configured but not running. A drive with no
 * schedule is not a finding — plenty of drives are not meant to have one — but
 * a schedule that has silently stopped is exactly the failure nobody notices
 * until the day they need to restore.
 */
export const snapshotFindings = (all: Raw, now = Date.now()): Finding[] => {
  const out: Finding[] = [];
  const entries = [
    ...arr(all.shared).map((s) => ({ s, name: str(obj(s.sharedDrive).name) ?? "shared drive" })),
    ...arr(all.personal).map((s) => ({
      s,
      name: `${str(obj(s.user).username) ?? "personal"}'s personal drive`,
    })),
  ];
  for (const { s, name } of entries) {
    if (obj(s.schedule).enable !== true) continue;
    const last = str(s.lastSnapshotTime);
    const age = daysSince(last, now);
    if (s.paused === true) {
      out.push({
        severity: "warning",
        area: "snapshots",
        message:
          `Scheduled snapshots of ${name} are paused: ${describePauseReason(str(s.pauseReason)) ?? "no reason given"}` +
          (age !== undefined
            ? `. The last one is ${age} day(s) old (${last}).`
            : ". None exists yet."),
      });
    } else if (age !== undefined && age > 2) {
      out.push({
        severity: "warning",
        area: "snapshots",
        message: `${name} is scheduled for snapshots but the last one is ${age} day(s) old.`,
      });
    }
  }
  return out;
};

/**
 * `remoteTasks` is undefined when the list could not be read. That must not
 * read as "no backup configured": a 403 on the task list once produced that
 * finding next to a note saying backups could not be read.
 */
export const backupFindings = (
  remoteTasks: unknown,
  m365Tasks: unknown,
  drives: Raw[],
): Finding[] => {
  const out: Finding[] = [];
  const tasks = arr(remoteTasks);
  for (const t of tasks) {
    const run = obj(t.lastTaskRun);
    const status = str(run.status) ?? str(t.status);
    if (status && /fail|error/i.test(status)) {
      out.push({
        severity: "warning",
        area: "backups",
        message:
          `Remote backup task ${str(t.name) ?? str(t.id) ?? "?"} last ran with status ${status}` +
          (str(run.updatedAt) ? ` (${str(run.updatedAt)}).` : "."),
      });
    }
  }
  for (const t of arr(m365Tasks)) {
    const status = str(obj(t.lastTaskRun).status) ?? str(t.status);
    if (status && /fail|error/i.test(status)) {
      out.push({
        severity: "warning",
        area: "backups",
        message: `M365 backup task ${str(t.name) ?? str(t.id) ?? "?"} status is ${status}.`,
      });
    }
  }
  if (Array.isArray(remoteTasks) && tasks.length === 0 && drives.length > 0) {
    out.push({
      severity: "info",
      area: "backups",
      message:
        "No remote backup task is configured, so every drive's only copy is on this UNAS. " +
        "RAID and snapshots protect against a failed disk and a deleted file, not against " +
        "losing the device.",
    });
  }
  return out;
};

const ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

export const overallStatus = (findings: Finding[]): "critical" | "warning" | "ok" =>
  findings.some((f) => f.severity === "critical")
    ? "critical"
    : findings.some((f) => f.severity === "warning")
      ? "warning"
      : "ok";

export const sortFindings = (findings: Finding[]): Finding[] =>
  findings.toSorted((a, b) => ORDER[a.severity] - ORDER[b.severity]);
