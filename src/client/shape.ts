/**
 * Response shaping: raw Drive payloads in, the fields someone asks about out.
 *
 * Built against a live UNAS Pro 4 on Drive 4.4.31, whose bodies are the
 * fixtures in `test/fixtures`. Everything here is defensive about shape —
 * fields are read with `num`/`str` rather than trusted — because the API is
 * undocumented and a release that renames one field must degrade one value to
 * `undefined`, not throw away the whole answer.
 *
 * Sizes are rendered in DECIMAL units (1 TB = 10^12 bytes) because that is what
 * the Drive web app shows; a figure that disagrees with the dashboard by 9%
 * reads as a bug even when it is only a unit.
 */

type Raw = Record<string, unknown>;

export const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

export const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

export const obj = (v: unknown): Raw => (typeof v === "object" && v !== null ? (v as Raw) : {});

export const arr = (v: unknown): Raw[] =>
  Array.isArray(v) ? v.filter((x): x is Raw => typeof x === "object" && x !== null) : [];

/** Drop undefined values, so absent fields cost nothing. */
export const compact = <T extends Raw>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

/** 7992829280256 -> "7.99 TB". Decimal, to match the Drive web app. */
export const formatBytes = (bytes: number | undefined): string | undefined => {
  if (bytes === undefined) return undefined;
  if (bytes < 1000) return `${bytes} B`;
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${UNITS[unit]}`;
};

const percent = (part: number | undefined, whole: number | undefined): number | undefined =>
  part !== undefined && whole !== undefined && whole > 0
    ? Math.round((part / whole) * 1000) / 10
    : undefined;

/**
 * Drive quotas are GIGABYTES, not bytes, and -1 means unlimited. A shared drive
 * reporting `quota: 128` holds 128 GB, not 128 bytes — read from how the web
 * app converts it (`convertSize(quota, GB, B)`).
 */
export const quotaBytes = (quota: unknown): number | undefined => {
  const q = num(quota);
  return q === undefined || q < 0 ? undefined : q * 1_000_000_000;
};

/** Hours on the clock as something a person reads: 6306 -> "263 days". */
const powerOn = (hours: number | undefined): string | undefined => {
  if (hours === undefined || hours === 0) return undefined;
  if (hours < 48) return `${hours} hours`;
  const days = Math.round(hours / 24);
  return days < 730 ? `${days} days` : `${(days / 365).toFixed(1)} years`;
};

// ── storage ────────────────────────────────────────────────────────────────

/**
 * One drive bay. Empty bays are reduced to their slot id by the caller: a
 * 4-bay UNAS with two disks would otherwise spend half the answer on zeros.
 */
export const summarizeDisk = (d: Raw, cache = false): Raw =>
  compact({
    slot: str(d.slotId),
    kind: cache ? "cache" : "bay",
    type: str(d.type),
    model: str(d.model),
    serial: str(d.serial),
    size: formatBytes(num(d.size)),
    state: str(d.state),
    healthScore: num(d.healthScore),
    temperatureC: num(d.temperature),
    poweredOn: powerOn(num(d.powerOnHours)),
    badSectors: num(d.badSectorCount),
    uncorrectableSectors: num(d.uncorrectableSectorCount),
    smartReadErrors: num(d.smartReadErrorCount),
    /** SSD endurance remaining, percent. Absent on hard disks. */
    lifeRemainingPercent: num(d.lifeSpan),
    riskReasons: nonEmpty(d.riskReasons),
    incompatibleReasons: nonEmpty(d.incompatibleReasons),
    hotSpare: d.isGlobalHotSpare === true || d.isLocalHotSpare === true ? true : undefined,
    rpm: num(d.rpm) || undefined,
    firmware: str(d.firmware),
  });

const nonEmpty = (v: unknown): unknown[] | undefined =>
  Array.isArray(v) && v.length > 0 ? v : undefined;

const isEmptyBay = (d: Raw): boolean => str(d.state) === "empty";

/** A RAID group, with the gap between what it is and what it was told to be. */
const summarizeRaidGroup = (g: Raw): Raw => {
  const progress = num(g.progress);
  return compact({
    current: str(g.currentLevel),
    target: str(g.configLevel),
    protection:
      num(g.currentProtection) !== undefined
        ? `${num(g.currentProtection)}/${num(g.expectedProtection) ?? "?"} disk failures tolerated`
        : undefined,
    /** Set only while the group is rebuilding or migrating. */
    progressPercent: progress !== undefined && progress > 0 ? progress : undefined,
    estimateSeconds: num(g.estimate) || undefined,
    recommendedDiskSize: formatBytes(num(g.recommendedDiskSize)),
  });
};

export type PoolUsage = {
  used?: number;
  available?: number;
  capacity?: number;
  usedByPersonalDrives?: number;
  usedBySharedDrives?: number;
  usedByM365?: number;
};

/**
 * The storage picture: pools with their RAID state, cache and usage breakdown,
 * then every occupied bay. Built from `v2/storage` plus `v2/storage/usage`,
 * which is where the free-space figure the dashboard shows comes from — the
 * pool's own `usage` is the filesystem's view and runs a few hundred KB off.
 */
export const summarizeStorage = (storage: Raw, usage: Record<string, PoolUsage>): Raw => {
  const disks = arr(storage.disks);
  const cacheSlots = arr(storage.cacheSlots);
  return compact({
    pools: arr(storage.pools).map((p) => {
      const id = str(p.id);
      const u = (id && usage[id]) || {};
      const capacity = num(u.capacity) ?? num(p.capacity);
      const used = num(u.used) ?? num(p.usage);
      const free =
        num(u.available) ??
        (capacity !== undefined && used !== undefined ? capacity - used : undefined);
      const cache = obj(p.cache);
      const composition = obj(cache.composition);
      const scrub = obj(p.dataScrubbing);
      const groups = arr(p.raidGroups);
      const members = disks.filter((d) => str(d.poolId) === id);
      const personal = num(u.usedByPersonalDrives);
      const shared = num(u.usedBySharedDrives);
      const m365 = num(u.usedByM365);
      return compact({
        number: num(p.number),
        id,
        status: str(p.status),
        raid: groups.length === 1 ? summarizeRaidGroup(groups[0]!) : groups.map(summarizeRaidGroup),
        preferredLevel: str(p.preferLevel),
        capacity: formatBytes(capacity),
        used: formatBytes(used),
        free: formatBytes(free),
        usedPercent: percent(used, capacity),
        breakdown: compact({
          personalDrives: formatBytes(personal),
          sharedDrives: formatBytes(shared),
          m365Backup: formatBytes(m365),
          systemAndOther:
            used !== undefined && personal !== undefined && shared !== undefined
              ? formatBytes(Math.max(0, used - personal - shared - (m365 ?? 0)))
              : undefined,
        }),
        disks: members.map((d) => str(d.slotId)).filter(Boolean),
        ssdCache:
          Object.keys(cache).length === 0
            ? undefined
            : compact({
                status: str(cache.status),
                mode: str(cache.mode),
                size: formatBytes(num(cache.size)),
                used: formatBytes(num(composition.used)),
                dirty: formatBytes(num(composition.dirty)),
                readHitRatePercent: num(composition.readHitRate),
                writeHitRatePercent: num(composition.writeHitRate),
                raid: arr(cache.raidGroups).map(summarizeRaidGroup)[0],
              }),
        scrubbing: compact({
          status: str(scrub.status),
          scheduled: obj(scrub.schedule).enabled === true,
          lastRun: scrub.lastTaskRun ?? undefined,
          nextRun: scrub.nextRun ?? undefined,
        }),
      });
    }),
    disks: disks.filter((d) => !isEmptyBay(d)).map((d) => summarizeDisk(d)),
    emptyBays: disks.filter(isEmptyBay).map((d) => str(d.slotId)),
    cacheSlots: cacheSlots.filter((d) => !isEmptyBay(d)).map((d) => summarizeDisk(d, true)),
    emptyCacheSlots: cacheSlots.filter(isEmptyBay).map((d) => str(d.slotId)),
    expansions: storage.expansions ?? undefined,
  });
};

// ── drives and snapshots ───────────────────────────────────────────────────

const PAUSE_REASONS: Record<string, string> = {
  ErrSnapshotStorageLow:
    "the storage pool has under 10% free space; snapshots resume once space is freed",
};

/** A console pause code as a sentence, or the code itself when it is one this server has not seen. */
export const describePauseReason = (code: string | undefined): string | undefined =>
  code ? (PAUSE_REASONS[code] ?? code) : undefined;

/** `{interval: 60, weekdays: "*", firstRunTime: "0:00", lastRunTime: "0:00"}` -> "daily at 0:00". */
export const describeSchedule = (s: Raw): string | undefined => {
  if (s.enable !== true) return undefined;
  const weekdays = str(s.weekdays);
  const monthdays = str(s.monthdays);
  const first = str(s.firstRunTime);
  const last = str(s.lastRunTime);
  const interval = num(s.interval);
  const days = monthdays
    ? `on day(s) ${monthdays} of the month`
    : !weekdays || weekdays === "*"
      ? "daily"
      : `on weekdays ${weekdays} (0 = Sunday)`;
  if (first && (!last || last === first)) return `${days} at ${first}`;
  if (first && last && interval) return `${days}, every ${interval} min from ${first} to ${last}`;
  return days;
};

/** The snapshot state the console reports per drive, under either listing. */
export const summarizeSnapshotState = (s: Raw): Raw | undefined => {
  if (Object.keys(s).length === 0) return undefined;
  const schedule = obj(s.schedule);
  const reason = str(s.pauseReason);
  return compact({
    scheduled: schedule.enable === true,
    schedule: describeSchedule(schedule),
    count: num(s.totalCount),
    keep: num(s.maxCount) || undefined,
    locked: num(s.lockedCount) || undefined,
    last: str(s.lastSnapshotTime),
    next: str(s.nextSnapshotTime),
    // Every drive reports `paused` once the pool runs low, scheduled or not;
    // it only matters for a drive that would otherwise be taking snapshots.
    paused:
      s.paused === true && schedule.enable === true
        ? (describePauseReason(reason) ?? true)
        : undefined,
    restoring: s.restoringDrive === true ? true : undefined,
  });
};

/**
 * Index the `v1/systems/snapshot` answer by drive id. Shared drives key on
 * `sharedDrive.id`; personal drives on `storageProfile.id`, which is the
 * personal drive's id in `v2/drives`.
 */
export const indexSnapshotStates = (all: Raw): Map<string, Raw> => {
  const out = new Map<string, Raw>();
  for (const s of arr(all.shared)) {
    const id = str(obj(s.sharedDrive).id);
    if (id) out.set(id, s);
  }
  for (const s of arr(all.personal)) {
    const id = str(obj(s.storageProfile).id);
    if (id) out.set(id, s);
  }
  return out;
};

const ownerName = (owner: Raw): string | undefined =>
  [str(owner.firstName), str(owner.lastName)].filter(Boolean).join(" ") || undefined;

export const summarizeDrive = (d: Raw, snapshot: Raw | undefined): Raw => {
  const protections = obj(d.protections);
  const usage = num(d.usage);
  const quota = quotaBytes(d.quota);
  return compact({
    id: str(d.id),
    name: str(d.name),
    type: str(d.type),
    owner: d.owner ? ownerName(obj(d.owner)) : undefined,
    status: str(d.status),
    usage: formatBytes(usage),
    quota: quota === undefined ? "unlimited" : formatBytes(quota),
    quotaUsedPercent: percent(usage, quota),
    members: num(d.memberCount),
    encryption: str(protections.encryptionStatus),
    remoteBackup: protections.remoteBackupEnabled === true,
    recycleBin: typeof d.sambaRecycleEnabled === "boolean" ? d.sambaRecycleEnabled : undefined,
    snapshots: snapshot ? summarizeSnapshotState(snapshot) : undefined,
  });
};

export const summarizeSnapshot = (s: Raw): Raw =>
  compact({
    id: str(s.id),
    createdAt: str(s.createdAt),
    name: str(s.name),
    description: str(s.description),
    locked: s.locked === true ? true : undefined,
  });

// ── logs ───────────────────────────────────────────────────────────────────

export type LogDefinitions = {
  events: Record<string, { title?: string; description?: string }>;
  types: Record<string, string>;
  categoryTypes: Record<string, string[]>;
};

export const parseLogDefinitions = (raw: Raw): LogDefinitions => ({
  events: obj(raw.events) as LogDefinitions["events"],
  types: obj(raw.types) as Record<string, string>,
  categoryTypes: obj(raw.categoryTypes) as Record<string, string[]>,
});

/** "{drive} was skipped" + {drive: "Shared_Drive"} -> "Shared_Drive was skipped". */
const render = (template: string, data: Raw): string =>
  template.replace(/\{(\w+)\}/g, (whole, key: string) => {
    const v = data[key];
    return typeof v === "string" || typeof v === "number" ? String(v) : whole;
  });

/**
 * One log entry, rendered into the sentence the web app would show. The raw
 * entry is an event name plus a data bag (`{drive: "Shared_Drive"}`) and a
 * `panels` block of UI links; the sentence is the part anyone reads, and the
 * template that makes it lives in `v2/systems/log-definitions`.
 */
export const summarizeLog = (log: Raw, defs: LogDefinitions | undefined): Raw => {
  const name = str(log.name) ?? "";
  const def = defs?.events[name];
  const data = obj(log.data);
  return compact({
    time: str(log.createdAt),
    severity: str(log.severity),
    type: str(log.type),
    event: name.replace(/V\d+$/, "") || undefined,
    title: def?.title,
    message: def?.description ? render(def.description, data) : undefined,
    // Without a template, the data bag is the only content there is.
    data: def?.description ? undefined : Object.keys(data).length ? data : undefined,
  });
};

// ── system ─────────────────────────────────────────────────────────────────

/**
 * The Drive app's own entry in UniFi OS's `/api/system`, for its version and
 * pending update. Searched for rather than addressed: `/api/system` nests its
 * controllers at different depths across UniFi OS releases.
 */
export const driveController = (system: Raw): Raw | undefined => {
  const stack: unknown[] = [system];
  while (stack.length > 0) {
    const next = stack.pop();
    if (Array.isArray(next)) stack.push(...next);
    else if (typeof next === "object" && next !== null) {
      const o = next as Raw;
      if (o.name === "drive" && o.type === "controller") return o;
      stack.push(...Object.values(o));
    }
  }
  return undefined;
};

export const summarizeSystem = (opts: {
  deviceInfo: Raw;
  info: Raw;
  fan: Raw | undefined;
  controller: Raw | undefined;
  now?: number;
}): Raw => {
  const { deviceInfo: d, info, fan, controller } = opts;
  const now = opts.now ?? Date.now();
  const memory = obj(d.memory);
  const cpu = obj(d.cpu);
  const total = num(memory.total);
  const available = num(memory.available);
  const started = str(d.startupTime);
  const uptimeSeconds = started ? Math.round((now - Date.parse(started)) / 1000) : undefined;
  const console = obj(info.console);
  return compact({
    name: str(d.name) ?? str(console.name),
    model: str(d.model) ?? str(console.model),
    site: str(d.fabricName),
    status: str(d.status),
    unifiOs: str(d.firmwareVersion) ?? str(info.firmwareVersion),
    drive: str(d.version) ?? str(info.version),
    driveUpdateAvailable: str(controller?.updateAvailable),
    timezone: str(console.timezone),
    startedAt: started,
    uptime:
      uptimeSeconds !== undefined && uptimeSeconds >= 0
        ? `${Math.floor(uptimeSeconds / 86400)}d ${Math.floor((uptimeSeconds % 86400) / 3600)}h`
        : undefined,
    // `currentload` is reported as-is: 0.11 on an idle UNAS, which reads as a
    // load average or a fraction, and the web app does not label it.
    cpu: compact({ load: num(cpu.currentload), temperatureC: num(cpu.temperature) }),
    // `memory` is in KiB, as /proc/meminfo reports it.
    memory: compact({
      total: formatBytes(total !== undefined ? total * 1024 : undefined),
      usedPercent:
        total !== undefined && available !== undefined
          ? percent(total - available, total)
          : undefined,
    }),
    network: arr(d.networkInterfaces).map((n) =>
      compact({
        interface: str(n.interfaceName),
        type: str(n.interface),
        connected: n.connected === true,
        link: str(n.linkSpeed),
        max: str(n.maxSpeed),
        address: str(n.address),
      }),
    ),
    fan: fan
      ? compact({
          mode: str(fan.currentProfile),
          available: Array.isArray(fan.availableProfiles) ? fan.availableProfiles : undefined,
        })
      : undefined,
    internet: typeof info.hasInternet === "boolean" ? info.hasInternet : undefined,
    remoteAccess:
      typeof info.remoteAccessEnabled === "boolean" ? info.remoteAccessEnabled : undefined,
    ssh: typeof info.sshEnabled === "boolean" ? info.sshEnabled : undefined,
  });
};

// ── stats ──────────────────────────────────────────────────────────────────

const round = (n: number, places = 1): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

/**
 * A series reduced to the numbers people ask about. Points are timestamped
 * from the window, since the series themselves are bare arrays and a `null`
 * marks a gap — not a zero, which would drag the average down.
 */
export const seriesStats = (values: unknown, window: Raw): Raw | undefined => {
  if (!Array.isArray(values)) return undefined;
  const start = num(window.start);
  const interval = num(window.interval);
  let sum = 0;
  let n = 0;
  let max: number | undefined;
  let maxAt: number | undefined;
  let last: number | undefined;
  values.forEach((v, i) => {
    if (typeof v !== "number" || !Number.isFinite(v)) return;
    sum += v;
    n += 1;
    last = v;
    if (max === undefined || v > max) {
      max = v;
      maxAt = i;
    }
  });
  // An empty series (IOPS on Drive 4.4) is omitted rather than reported as zero.
  if (n === 0) return undefined;
  return compact({
    avg: round(sum / n),
    max: max !== undefined ? round(max) : undefined,
    maxAt:
      maxAt !== undefined && start !== undefined && interval !== undefined
        ? new Date((start + maxAt * interval) * 1000).toISOString()
        : undefined,
    last: last !== undefined ? round(last) : undefined,
    samples: n,
  });
};

const firstAndLast = (values: unknown): [number, number] | undefined => {
  if (!Array.isArray(values)) return undefined;
  const nums = values.filter((v): v is number => typeof v === "number");
  return nums.length > 0 ? [nums[0]!, nums.at(-1)!] : undefined;
};

export const summarizeDiskSeries = (d: Raw, window: Raw): Raw => {
  const bad = firstAndLast(d.badSectorCount);
  const temps = Array.isArray(d.temperatures)
    ? d.temperatures.filter((v): v is number => typeof v === "number")
    : [];
  return compact({
    slot: str(d.slotId),
    type: str(d.type),
    serial: str(d.serial),
    temperatureC:
      temps.length > 0
        ? { min: Math.min(...temps), max: Math.max(...temps), last: temps.at(-1) }
        : undefined,
    readKBps: seriesStats(d.readKBPS, window),
    writeKBps: seriesStats(d.writeKBPS, window),
    // Growth during the window is the warning sign, not the count itself.
    badSectorsAdded: bad ? bad[1] - bad[0] : undefined,
  });
};

// ── generic ────────────────────────────────────────────────────────────────

/**
 * Keep scalars and one level of nested scalars, drop everything deeper. For
 * shapes this server has not seen populated on a live console (remote backup
 * and M365 tasks were empty on the reference UNAS), so they are trimmed by rule
 * rather than by a field list that might name the wrong fields.
 */
export const scalarsOf = (o: Raw, depth = 1): Raw => {
  const out: Raw = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === null || v === undefined || v === "") continue;
    if (typeof v !== "object") out[k] = v;
    else if (depth > 0 && !Array.isArray(v)) {
      const inner = scalarsOf(v as Raw, depth - 1);
      if (Object.keys(inner).length > 0) out[k] = inner;
    } else if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x !== "object")) {
      out[k] = v;
    }
  }
  return out;
};
