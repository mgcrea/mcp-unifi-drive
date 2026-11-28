import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { DriveClient } from "#/client/drive";
import { arr, str, summarizeLog } from "#/client/shape";
import type { ToolContext } from "#/tools/index";
import { timeArg, toEpochSeconds, wrap } from "#/tools/util";

type Raw = Record<string, unknown>;

/**
 * Types that are one line per sign-in or per file touched. On the reference
 * UNAS, 99 of the latest 100 entries were `userAccess` — one per SMB
 * reconnect — so a default that includes them shows nothing else.
 */
const NOISY_TYPES = ["userAccess", "fileActivity"];

/** Used when the console's own definitions cannot be read. Drive 4.4.31's list. */
const KNOWN_TYPES = [
  "backups",
  "directoryIntegration",
  "diskEnclosure",
  "drive",
  "driveEncryption",
  "fanMode",
  "fileActivity",
  "fileServices",
  "hotSpare",
  "iscsi",
  "scrubbing",
  "sharedLinks",
  "snapshots",
  "ssdCache",
  "storagePool",
  "usbActivity",
  "userAccess",
  "userAndDriveManagement",
];

const CATEGORY_TYPES: Record<string, string[]> = {
  activity: ["userAccess", "userAndDriveManagement", "fileActivity"],
  settings: [
    "backups",
    "snapshots",
    "sharedLinks",
    "fileServices",
    "driveEncryption",
    "fanMode",
    "directoryIntegration",
  ],
  storage: ["storagePool", "drive", "ssdCache", "scrubbing"],
};

export const registerLogTools = (
  server: McpServer,
  client: DriveClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "unifi_drive_list_logs",
    {
      title: "UniFi Drive: List Logs",
      description:
        "The UNAS system log, newest first, each entry rendered as the sentence the web app " +
        'shows ("A scheduled snapshot for Shared_Drive was skipped due to insufficient storage ' +
        'space."). Filter by severity, category, type and time. Sign-ins and file activity are ' +
        "EXCLUDED by default because they bury everything else — one line per SMB reconnect — " +
        "so set `include_access` to see who connected from where. For a verdict rather than a " +
        "log, use unifi_drive_health_check. Page with `cursor`.",
      inputSchema: z.object({
        severities: z
          .array(z.enum(["low", "medium", "high", "very_high"]))
          .optional()
          .describe('Keep only these severities, e.g. ["high","very_high"]. Default: all.'),
        categories: z
          .array(z.enum(["activity", "settings", "storage"]))
          .optional()
          .describe(
            'Keep only these categories: "storage" (pool, disks, cache, scrubbing), "settings" ' +
              '(snapshots, backups, file services…), "activity" (sign-ins, file and user ' +
              "changes). Overrides the default exclusion of sign-ins when it names activity.",
          ),
        types: z
          .array(z.string())
          .optional()
          .describe(
            'Exact log types, e.g. ["snapshots","storagePool"]. Overrides `categories`. Known ' +
              `types: ${KNOWN_TYPES.join(", ")}.`,
          ),
        include_access: z
          .boolean()
          .default(false)
          .describe(
            "Include sign-ins (userAccess) and file activity when no `types` or `categories` " +
              "are given. Defaults to false.",
          ),
        since: timeArg("Oldest entry to return."),
        until: timeArg("Newest entry to return. Defaults to now."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(30)
          .describe("Entries per page (1-100). Defaults to 30."),
        cursor: z
          .string()
          .optional()
          .describe("`nextCursor` from a previous call, to fetch the next (older) page."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ severities, categories, types, include_access, since, until, limit, cursor }) =>
      wrap(async () => {
        const defs = await ctx.catalog.logDefinitions();
        const known =
          defs && Object.keys(defs.types).length > 0 ? Object.keys(defs.types) : KNOWN_TYPES;
        const byCategory =
          defs && Object.keys(defs.categoryTypes).length > 0 ? defs.categoryTypes : CATEGORY_TYPES;

        let typeFilter: string[] | undefined;
        if (types && types.length > 0) typeFilter = types;
        else if (categories && categories.length > 0) {
          typeFilter = categories.flatMap((c) => byCategory[c] ?? []);
        } else if (!include_access) {
          typeFilter = known.filter((t) => !NOISY_TYPES.includes(t));
        }

        const body = await client.get<Raw>("v2/systems/logs", {
          limit,
          ...(severities && severities.length > 0 ? { severities } : {}),
          ...(typeFilter ? { types: typeFilter } : {}),
          ...(since ? { after: toEpochSeconds(since) } : {}),
          ...(until ? { before: toEpochSeconds(until) } : {}),
          ...(cursor ? { nextToken: cursor } : {}),
        });
        const logs = arr(body.logs).map((l) => summarizeLog(l, defs));
        const next = str(body.nextToken);
        return {
          count: logs.length,
          ...(typeFilter && !types && !categories ? { excluded: NOISY_TYPES } : {}),
          logs,
          // The console hands back a token even on the last page; only a full
          // page means there may be more.
          ...(next && logs.length >= limit ? { nextCursor: next } : {}),
        };
      }),
  );
};
