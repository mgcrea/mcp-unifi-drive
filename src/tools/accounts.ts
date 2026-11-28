import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { DriveClient } from "#/client/drive";
import { arr, compact, formatBytes, num, obj, scalarsOf, str } from "#/client/shape";
import type { ToolContext } from "#/tools/index";
import { confirmArg, segment, wrap } from "#/tools/util";

type Raw = Record<string, unknown>;

const settle = <T>(p: Promise<T>): Promise<T | undefined> => p.catch(() => undefined);

const enabled = (v: Raw | undefined, key = "enable"): boolean | undefined =>
  v && typeof v[key] === "boolean" ? (v[key] as boolean) : undefined;

export const registerAccountTools = (
  server: McpServer,
  client: DriveClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "unifi_drive_list_users",
    {
      title: "UniFi Drive: List Users",
      description:
        "Drive users with their username, name, email, groups, and how much their personal " +
        "drive holds; then the groups with their members by name. Users are the people with " +
        "file access; console admins who never use Drive may not appear.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      wrap(async () => {
        const [users, groups, drives] = await Promise.all([
          client.v1<Raw[]>("v1/users"),
          settle(client.v1<Raw[]>("v1/groups")),
          settle(client.get<Raw>("v2/drives")),
        ]);
        const personal = new Map(
          arr(drives?.drives)
            .filter((d) => str(d.type) === "personal")
            .map((d) => [str(obj(d.owner).id) ?? "", num(d.usage)]),
        );
        const names = new Map(
          arr(users).map((u) => [str(u.id) ?? "", str(u.username) ?? str(u.fullName)]),
        );
        const groupList = arr(groups);
        return {
          users: arr(users).map((u) => {
            const id = str(u.id) ?? "";
            return compact({
              id,
              username: str(u.username),
              name: str(u.fullName),
              email: str(u.email),
              groups: groupList
                .filter((g) => Array.isArray(g.userIds) && g.userIds.includes(id))
                .map((g) => str(g.name)),
              personalDrive: personal.has(id) ? formatBytes(personal.get(id)) : undefined,
            });
          }),
          groups: groupList.map((g) =>
            compact({
              id: str(g.id),
              name: str(g.name),
              type: str(g.type),
              // A member id this listing cannot name is an admin without Drive
              // access, kept as an id rather than dropped.
              members: Array.isArray(g.userIds)
                ? g.userIds.map((id) => names.get(String(id)) ?? String(id))
                : undefined,
            }),
          ),
        };
      }),
  );

  server.registerTool(
    "unifi_drive_list_services",
    {
      title: "UniFi Drive: List Services",
      description:
        "Which file services the UNAS offers: SMB, NFS, Time Machine, rsync and public share " +
        "links, each on or off, plus the addresses clients reach it on.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      wrap(async () => {
        const [smb, nfs, tm, rsync, sharing, settings] = await Promise.all([
          settle(client.v1<Raw>("v1/services/smb/settings")),
          settle(client.v1<Raw>("v1/services/nfs/settings")),
          settle(client.v1<Raw>("v1/services/time-machine/settings")),
          settle(client.get<Raw>("v2/services/rsync/settings")),
          settle(client.v1<Raw>("v1/file-sharing/info")),
          settle(client.v1<Raw>("v1/services/settings")),
        ]);
        const addresses = arr(settings?.networkInterfaces)
          .filter((n) => n.connected === true)
          .map((n) => str(n.address))
          .filter(Boolean);
        return compact({
          smb: enabled(smb),
          nfs: enabled(nfs),
          timeMachine: enabled(tm),
          rsync: enabled(rsync),
          shareLinks: enabled(sharing, "enabled"),
          addresses,
          customDomain: str(settings?.customDomain),
          ...(addresses[0] && enabled(smb) ? { smbUrl: `smb://${addresses[0]}` } : {}),
        });
      }),
  );

  server.registerTool(
    "unifi_drive_list_backups",
    {
      title: "UniFi Drive: List Backups",
      description:
        "Off-device backups: remote backup tasks (to Google Drive, OneDrive, Dropbox, S3, " +
        "Wasabi, B2 or UniFi Cloud Storage) with their destination accounts, and Microsoft 365 " +
        "backup tasks with their tenants. Each task's last run says whether it succeeded. An " +
        "empty list means every drive's only copy is on this UNAS.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      wrap(async () => {
        const [tasks, accounts, m365, tenants] = await Promise.all([
          client.v1<Raw[]>("v1/remote-backup/tasks"),
          settle(client.v1<Raw[]>("v1/remote-backup/accounts")),
          settle(client.get<Raw>("v2/m365-backup/tasks")),
          settle(client.get<Raw>("v2/m365-backup/tenants")),
        ]);
        // These shapes were empty on the reference UNAS, so they are trimmed by
        // rule (scalars and one nested level) rather than by a guessed field list.
        return {
          remoteBackup: {
            tasks: arr(tasks).map((t) => scalarsOf(t)),
            accounts: arr(accounts).map((a) => scalarsOf(a)),
          },
          m365: {
            tasks: arr(m365?.tasks).map((t) => scalarsOf(t)),
            tenants: arr(tenants?.tenants).map((t) => scalarsOf(t)),
          },
        };
      }),
  );

  if (!ctx.config.allowWrites) return;

  server.registerTool(
    "unifi_drive_run_backup_task",
    {
      title: "UniFi Drive: Run Backup Task",
      description:
        "Start a remote backup task now instead of waiting for its schedule. Returns once the " +
        "console accepts it; follow progress with unifi_drive_list_backups.",
      inputSchema: z.object({
        task_id: z.string().min(1).describe("Task id from unifi_drive_list_backups."),
        confirm: confirmArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ task_id }) =>
      wrap(async () => {
        await client.write("POST", `v1/remote-backup/run-task/${segment(task_id)}`);
        return { started: true, task_id };
      }),
  );
};
