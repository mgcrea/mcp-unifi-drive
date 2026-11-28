import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { DriveClient } from "#/client/drive";
import { DriveApiError } from "#/client/errors";
import {
  arr,
  indexSnapshotStates,
  obj,
  str,
  summarizeDrive,
  summarizeSnapshot,
} from "#/client/shape";
import type { ToolContext } from "#/tools/index";
import { confirmArg, driveArg, segment, wrap } from "#/tools/util";

type Raw = Record<string, unknown>;

/**
 * Find a drive by id, name, or — for a personal drive — its owner. Drive
 * addresses shared drives by NAME in its snapshot endpoints and by id
 * everywhere else, so a caller holding either must be able to reach both.
 */
export const resolveDrive = async (client: DriveClient, ref: string): Promise<Raw> => {
  const drives = arr((await client.get<Raw>("v2/drives")).drives);
  const needle = ref.trim().toLowerCase();
  const owner = (d: Raw): string =>
    [str(obj(d.owner).firstName), str(obj(d.owner).lastName)]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
  const found =
    drives.find((d) => str(d.id) === ref.trim()) ??
    drives.find((d) => str(d.name)?.toLowerCase() === needle) ??
    drives.find((d) => str(d.type) === "personal" && owner(d) === needle);
  if (!found) {
    const names = drives.map((d) => str(d.name)).filter(Boolean);
    throw new Error(
      `No drive matches "${ref}". Drives on this UNAS: ${names.join(", ") || "none"}.`,
    );
  }
  return found;
};

/** The snapshot endpoint for a drive, or undefined where Drive offers none to an admin. */
const snapshotPath = (drive: Raw): string | undefined => {
  if (str(drive.type) === "shared") {
    return `v1/snapshots/shared/${segment(str(drive.name) ?? "")}`;
  }
  const ownerId = str(obj(drive.owner).id);
  return ownerId ? `v1/snapshots/personal/${segment(ownerId)}` : undefined;
};

/** Drive exposes snapshot writes for shared drives only; personal ones belong to their owner. */
const sharedOnly = (d: Raw, what: string): string => {
  if (str(d.type) !== "shared") {
    throw new Error(
      `${str(d.name) ?? "This drive"} is a personal drive. Drive only lets its owner ${what} ` +
        "its snapshots, from their own session; an admin account cannot.",
    );
  }
  return str(d.name) ?? "";
};

export const registerDriveTools = (
  server: McpServer,
  client: DriveClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "unifi_drive_list_drives",
    {
      title: "UniFi Drive: List Drives",
      description:
        "Every shared and personal drive: usage, quota (and how full it is), member count, " +
        "encryption, whether remote backup and the SMB recycle bin are on, and its snapshot " +
        "state — schedule, how many are kept, the last and next one, and whether snapshots are " +
        "paused and why. Use it to answer 'what is using the space?' and 'are my snapshots " +
        "running?'. Quotas are reported in real units; the console stores them as GB.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      wrap(async () => {
        const [drives, snapshots] = await Promise.all([
          client.get<Raw>("v2/drives"),
          client.v1<Raw>("v1/systems/snapshot").catch(() => ({})),
        ]);
        const states = indexSnapshotStates(snapshots);
        const list = arr(drives.drives).map((d) => summarizeDrive(d, states.get(str(d.id) ?? "")));
        return { count: list.length, drives: list };
      }),
  );

  server.registerTool(
    "unifi_drive_list_snapshots",
    {
      title: "UniFi Drive: List Snapshots",
      description:
        "The snapshots kept for one drive, newest first: id, when it was taken, its " +
        "description, and whether it is locked against automatic rotation. Use the ids with " +
        "unifi_drive_delete_snapshot (when writes are enabled). For whether snapshots are " +
        "running at all, unifi_drive_list_drives is cheaper.",
      inputSchema: z.object({
        drive: driveArg,
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(20)
          .describe(
            "Most recent snapshots to return. Defaults to 20; `total` gives the full count.",
          ),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ drive, limit }) =>
      wrap(async () => {
        const d = await resolveDrive(client, drive);
        const path = snapshotPath(d);
        let list: Raw[] = [];
        let notFound = false;
        if (path) {
          try {
            list = arr(await client.v1(path));
          } catch (err) {
            // A personal drive that has never had a snapshot answers 404 rather
            // than an empty list (seen live). The path itself is the web app's
            // own (`/snapshots/personal/:userId`), so a 404 is read as "none" —
            // and said so, in case a release moves it.
            if (!(err instanceof DriveApiError && err.status === 404)) throw err;
            notFound = true;
          }
        }
        // By instant, not by string: the offsets change across DST (+02:00 in
        // October, +01:00 in November), so string order is not time order.
        const at = (x: Raw): number => Date.parse(String(x.createdAt ?? "")) || 0;
        const sorted = list.toSorted((a, b) => at(b) - at(a));
        return {
          drive: str(d.name),
          type: str(d.type),
          total: sorted.length,
          snapshots: sorted.slice(0, limit).map(summarizeSnapshot),
          ...(notFound
            ? {
                note:
                  "The console answered 404, which it does for a drive that has never had a " +
                  "snapshot. unifi_drive_list_drives shows the count it keeps for this drive.",
              }
            : {}),
        };
      }),
  );

  if (!ctx.config.allowWrites) return;

  server.registerTool(
    "unifi_drive_create_snapshot",
    {
      title: "UniFi Drive: Create Snapshot",
      description:
        "Take a snapshot of a shared drive now. Snapshots are copy-on-write, so creation is " +
        "fast, but the console refuses while the pool is under 10% free — check " +
        "unifi_drive_health_check first if the pool is nearly full.",
      inputSchema: z.object({
        drive: driveArg,
        description: z
          .string()
          .max(200)
          .default("")
          .describe('Optional note stored with the snapshot, e.g. "before reorganising /photos".'),
        locked: z
          .boolean()
          .default(false)
          .describe("Lock it so scheduled rotation never deletes it. Defaults to false."),
        confirm: confirmArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ drive, description, locked }) =>
      wrap(async () => {
        const d = await resolveDrive(client, drive);
        const name = sharedOnly(d, "take");
        await client.write("POST", `v1/snapshots/shared/${segment(name)}`, {
          body: { description, locked },
        });
        return { requested: true, drive: name, note: "Check it with unifi_drive_list_snapshots." };
      }),
  );

  server.registerTool(
    "unifi_drive_delete_snapshot",
    {
      title: "UniFi Drive: Delete Snapshot",
      description:
        "Permanently delete one snapshot of a shared drive, freeing the space only it was " +
        "holding. This cannot be undone: the files it preserved are gone unless another " +
        "snapshot still holds them. Take the id from unifi_drive_list_snapshots.",
      inputSchema: z.object({
        drive: driveArg,
        snapshot_id: z
          .string()
          .min(1)
          .describe("Snapshot id from unifi_drive_list_snapshots, a UUID."),
        confirm: confirmArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ drive, snapshot_id }) =>
      wrap(async () => {
        const d = await resolveDrive(client, drive);
        const name = sharedOnly(d, "delete");
        await client.write(
          "DELETE",
          `v1/snapshots/shared/${segment(name)}/${segment(snapshot_id)}`,
        );
        return { deleted: true, drive: name, snapshot_id };
      }),
  );
};
