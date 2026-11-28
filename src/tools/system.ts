import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { DriveClient } from "#/client/drive";
import {
  backupFindings,
  overallStatus,
  snapshotFindings,
  sortFindings,
  storageFindings,
  type Finding,
} from "#/client/health";
import {
  arr,
  driveController,
  formatBytes,
  num,
  obj,
  str,
  summarizeLog,
  summarizeSystem,
  type PoolUsage,
} from "#/client/shape";
import type { ToolContext } from "#/tools/index";
import { confirmArg, wrap } from "#/tools/util";

type Raw = Record<string, unknown>;

/**
 * A call whose failure must not sink the whole answer. The health check reads
 * a dozen endpoints, and one that moved in a Drive release should cost one
 * finding, not the report.
 */
const settle = async <T>(p: Promise<T>): Promise<T | undefined> => {
  try {
    return await p;
  } catch {
    return undefined;
  }
};

export const registerSystemTools = (
  server: McpServer,
  client: DriveClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "unifi_drive_get_system",
    {
      title: "UniFi Drive: Get System",
      description:
        "The UNAS itself: name, model, UniFi OS and Drive versions (and whether a Drive update " +
        "is waiting), uptime, CPU load and temperature, memory, network links and fan mode. " +
        "For disks and RAID use unifi_drive_get_storage; for an overall verdict use " +
        "unifi_drive_health_check.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      wrap(async () => {
        const [deviceInfo, info, fan, system] = await Promise.all([
          client.get<Raw>("v2/systems/device-info"),
          client.v1<Raw>("v1/systems/info").catch(() => ({})),
          settle(client.get<Raw>("v2/systems/fan-control")),
          // UniFi OS, not Drive: the only place a pending Drive update shows.
          settle(client.getOs<Raw>("/api/system")),
        ]);
        return summarizeSystem({
          deviceInfo,
          info,
          fan,
          controller: system ? driveController(system) : undefined,
        });
      }),
  );

  server.registerTool(
    "unifi_drive_health_check",
    {
      title: "UniFi Drive: Health Check",
      description:
        "One verdict on the whole UNAS, as ranked findings: pool full or nearly full, degraded " +
        "RAID, a RAID level short of its target, disks at risk or hot or growing bad sectors, " +
        "SSD cache problems, snapshot schedules that have silently stopped, failed or missing " +
        "remote backups, a waiting Drive update, and the high-severity log events of the last " +
        "`days`. Start here for 'is my NAS OK?' — it reads about ten endpoints in parallel so " +
        "you do not have to, and each finding says what it means rather than echoing a status " +
        "code.",
      inputSchema: z.object({
        days: z
          .number()
          .int()
          .min(1)
          .max(90)
          .default(7)
          .describe("How far back to count high-severity log events. Defaults to 7."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ days }) =>
      wrap(async () => {
        const after = Math.floor(Date.now() / 1000) - days * 86_400;
        const [
          deviceInfo,
          storage,
          usage,
          snapshots,
          drives,
          remoteTasks,
          m365,
          logs,
          system,
          issues,
          defs,
        ] = await Promise.all([
          settle(client.get<Raw>("v2/systems/device-info")),
          settle(client.get<Raw>("v2/storage")),
          settle(client.get<Record<string, PoolUsage>>("v2/storage/usage")),
          settle(client.v1<Raw>("v1/systems/snapshot")),
          settle(client.get<Raw>("v2/drives")),
          settle(client.v1<Raw[]>("v1/remote-backup/tasks")),
          settle(client.get<Raw>("v2/m365-backup/tasks")),
          settle(
            client.get<Raw>("v2/systems/logs", {
              severities: ["high", "very_high"],
              after,
              limit: 100,
            }),
          ),
          settle(client.getOs<Raw>("/api/system")),
          settle(client.get<Raw>("v2/instant-support-issues")),
          ctx.catalog.logDefinitions(),
        ]);

        const findings: Finding[] = [
          ...(storage ? storageFindings(storage, usage ?? {}) : []),
          ...(snapshots ? snapshotFindings(snapshots) : []),
          ...backupFindings(remoteTasks, m365?.tasks, arr(drives?.drives)),
        ];

        for (const issue of arr(issues?.issues)) {
          findings.push({
            severity: "warning",
            area: "support",
            message: `Drive reports an issue: ${str(issue.title) ?? str(issue.key) ?? JSON.stringify(issue)}`,
          });
        }

        const update = str(system ? driveController(system)?.updateAvailable : undefined);
        if (update) {
          findings.push({
            severity: "info",
            area: "update",
            message: `Drive ${update} is available (running ${str(deviceInfo?.version) ?? "?"}).`,
          });
        }

        // Repeats collapse: a snapshot that fails every night is one finding
        // with a count, not thirty identical lines.
        const recent = arr(logs?.logs).map((l) => summarizeLog(l, defs));
        const byEvent = new Map<string, { count: number; latest: Raw }>();
        for (const l of recent) {
          const key = `${String(l.event)}|${String(l.message ?? "")}`;
          const seen = byEvent.get(key);
          if (seen) seen.count += 1;
          else byEvent.set(key, { count: 1, latest: l });
        }

        const unavailable = [
          !storage && "storage pools and disks",
          !deviceInfo && "device info",
          !usage && "pool usage",
          !snapshots && "snapshot status",
          !remoteTasks && "remote backups",
          !logs && "logs",
        ].filter(Boolean);

        const pool = arr(storage?.pools)[0];
        const poolUsage = pool ? (usage ?? {})[str(pool.id) ?? ""] : undefined;
        // "The pool is full" begs "full of what?", so the answer comes with it.
        const lowOnSpace = findings.some((f) => f.area === "pool" && f.severity !== "info");
        const largestDrives = lowOnSpace
          ? arr(drives?.drives)
              .toSorted((a, b) => (num(b.usage) ?? 0) - (num(a.usage) ?? 0))
              .slice(0, 3)
              .map((d) => ({
                name: str(d.name),
                type: str(d.type),
                usage: formatBytes(num(d.usage)),
              }))
          : undefined;

        return {
          console: deviceInfo
            ? { name: deviceInfo.name, model: deviceInfo.model, drive: deviceInfo.version }
            : undefined,
          status: overallStatus(findings),
          ...(poolUsage
            ? {
                pool: {
                  used: formatBytes(num(poolUsage.used)),
                  capacity: formatBytes(num(poolUsage.capacity)),
                  free: formatBytes(num(poolUsage.available)),
                  ...(largestDrives ? { largestDrives } : {}),
                },
              }
            : {}),
          findings: sortFindings(findings),
          recentHighSeverityEvents: [...byEvent.values()].map(({ count, latest }) => ({
            ...latest,
            ...(count > 1 ? { occurrences: count } : {}),
          })),
          ...(unavailable.length > 0
            ? {
                note: `Could not read: ${unavailable.join(", ")}. Those areas are missing from the findings.`,
              }
            : {}),
        };
      }),
  );

  if (!ctx.config.allowWrites) return;

  server.registerTool(
    "unifi_drive_set_fan_mode",
    {
      title: "UniFi Drive: Set Fan Mode",
      description:
        "Change the UNAS fan profile. `default` is what the web app calls Balanced. Quiet lets " +
        "disks run warmer; check temperatures with unifi_drive_get_storage after a change.",
      inputSchema: z.object({
        mode: z
          .enum(["quiet", "default", "cooling"])
          .describe('Fan profile: "quiet", "default" (Balanced in the web app), or "cooling".'),
        confirm: confirmArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ mode }) =>
      wrap(async () => {
        await client.write("PUT", "v2/systems/fan-control", { body: { profile: mode } });
        const fan = await client.get<Raw>("v2/systems/fan-control");
        return { mode: obj(fan).currentProfile };
      }),
  );
};
