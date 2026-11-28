import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { DriveClient } from "#/client/drive";
import { storageFindings, sortFindings } from "#/client/health";
import {
  arr,
  obj,
  seriesStats,
  summarizeDiskSeries,
  summarizeStorage,
  type PoolUsage,
} from "#/client/shape";
import type { ToolContext } from "#/tools/index";
import { confirmArg, segment, wrap } from "#/tools/util";

type Raw = Record<string, unknown>;

const round1 = (v: unknown): number | undefined =>
  typeof v === "number" ? Math.round(v * 10) / 10 : undefined;

/**
 * The window -> sample interval pairs the web app uses. The console refuses an
 * interval it does not like with "bad interval value", and these four are the
 * ones verified against a live UNAS.
 */
const WINDOWS = {
  "1h": { seconds: 3_600, interval: 60 },
  "24h": { seconds: 86_400, interval: 900 },
  "7d": { seconds: 604_800, interval: 3_600 },
  "30d": { seconds: 2_592_000, interval: 21_600 },
} as const;

export const registerStorageTools = (
  server: McpServer,
  client: DriveClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "unifi_drive_get_storage",
    {
      title: "UniFi Drive: Get Storage",
      description:
        "Storage pools, RAID and disks. Per pool: status, current and target RAID level (a " +
        "target above the current one is reached by adding disks, not a migration in flight " +
        "unless `progressPercent` is set), capacity, used and free space with a breakdown by " +
        "personal / shared drives / system, SSD cache hit rates, and scrubbing. Per disk: " +
        "model, size, state, health score, temperature, power-on time, bad and uncorrectable " +
        "sectors, SSD life remaining. Includes `findings` for anything that needs attention.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      wrap(async () => {
        const [storage, usage] = await Promise.all([
          client.get<Raw>("v2/storage"),
          client.get<Record<string, PoolUsage>>("v2/storage/usage").catch(() => ({})),
        ]);
        return {
          ...summarizeStorage(storage, usage),
          findings: sortFindings(storageFindings(storage, usage)),
        };
      }),
  );

  server.registerTool(
    "unifi_drive_get_io_stats",
    {
      title: "UniFi Drive: Get I/O Stats",
      description:
        "Throughput over a window, reduced to average / peak (with when) / latest: pool read " +
        "and write KB/s and IOPS, plus per-disk throughput, temperature range and any bad " +
        "sectors added during the window. Also the live network rate. Use it for 'is the NAS " +
        "busy?', 'what is hammering it?', or 'did a disk heat up overnight?'. Returns summaries, " +
        "not the raw series, unless `points` is set.",
      inputSchema: z.object({
        window: z
          .enum(["1h", "24h", "7d", "30d"])
          .default("24h")
          .describe(
            'Time window: "1h" (1-minute samples), "24h" (15-min), "7d" (hourly) or "30d" ' +
              "(6-hourly). Defaults to 24h.",
          ),
        disks: z
          .boolean()
          .default(true)
          .describe("Include per-disk series summaries. Defaults to true."),
        points: z
          .boolean()
          .default(false)
          .describe(
            "Also return the pool's raw read/write KB/s arrays (one value per sample, null for a " +
              "gap). Off by default: a 30d window is 120 points per series.",
          ),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ window, disks, points }) =>
      wrap(async () => {
        const { seconds, interval } = WINDOWS[window];
        const end = Math.floor(Date.now() / 1000);
        const range = { start: end - seconds, end, interval };
        const [pool, perDisk, network] = await Promise.all([
          client.v1<Raw>("v1/systems/storage-io-stats", range),
          disks
            ? client.get<Raw>("v2/systems/disk-stats", range).catch(() => undefined)
            : Promise.resolve(undefined),
          client.get<Raw>("v2/systems/network-io").catch(() => undefined),
        ]);
        const w = obj(pool.window);
        const series = obj(pool.series);
        return {
          window: {
            from: new Date(Number(w.start ?? range.start) * 1000).toISOString(),
            to: new Date(Number(w.end ?? end) * 1000).toISOString(),
            intervalSeconds: w.interval ?? interval,
          },
          pool: {
            readKBps: seriesStats(series.readKBPS, w),
            writeKBps: seriesStats(series.writeKBPS, w),
            readIOPS: seriesStats(series.readIOPS, w),
            writeIOPS: seriesStats(series.writeIOPS, w),
            ...(points
              ? { points: { readKBps: series.readKBPS, writeKBps: series.writeKBPS } }
              : {}),
          },
          ...(perDisk
            ? {
                disks: [
                  ...arr(obj(perDisk.series).disks).map((d) => ({
                    kind: "bay",
                    ...summarizeDiskSeries(d, obj(perDisk.window)),
                  })),
                  ...arr(obj(perDisk.series).cacheSlots).map((d) => ({
                    kind: "cache",
                    ...summarizeDiskSeries(d, obj(perDisk.window)),
                  })),
                ],
              }
            : {}),
          ...(network
            ? {
                networkNow: {
                  receiveKBps: round1(network.receiveKBPS),
                  transmitKBps: round1(network.transmitKBPS),
                },
              }
            : {}),
        };
      }),
  );

  if (!ctx.config.allowWrites) return;

  server.registerTool(
    "unifi_drive_run_smart_test",
    {
      title: "UniFi Drive: Run SMART Test",
      description:
        "Start a SMART self-test on one disk. A quick test takes minutes; an extended one reads " +
        "the whole surface and can take many hours on a large disk, during which the disk is " +
        "slower. Results appear in the disk's SMART history in the web app; this returns once " +
        "the test is accepted. A 409 means a test is already running on that disk.",
      inputSchema: z.object({
        slot: z
          .string()
          .min(1)
          .describe('Bay or cache slot id from unifi_drive_get_storage, e.g. "1".'),
        cache: z
          .boolean()
          .default(false)
          .describe("True for an M.2 SSD cache slot rather than a drive bay."),
        type: z.enum(["quick", "extended"]).default("quick").describe("Test type."),
        confirm: confirmArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ slot, cache, type }) =>
      wrap(async () => {
        const path = `v2/storage/${cache ? "cache-slots" : "disks"}/${segment(slot)}/smart-tests`;
        await client.write("POST", path, { body: { type } });
        return { started: true, slot, cache, type };
      }),
  );
};
