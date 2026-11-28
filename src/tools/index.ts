import type { SessionProvider } from "@mgcrea/unifi-protect";
import type { McpServer } from "@modelcontextprotocol/server";

import type { Catalog } from "#/client/catalog";
import type { DriveClient } from "#/client/drive";
import { isConfigured, type Config } from "#/config";
import { registerAccountTools } from "#/tools/accounts";
import { registerDriveTools } from "#/tools/drives";
import { registerLogTools } from "#/tools/logs";
import { registerRequestTool } from "#/tools/request";
import { registerStatusTools } from "#/tools/status";
import { registerStorageTools } from "#/tools/storage";
import { registerSystemTools } from "#/tools/system";

export type ToolContext = {
  config: Config;
  session: SessionProvider;
  catalog: Catalog;
};

/**
 * Register the UniFi Drive tools.
 *
 * unifi_drive_auth_status comes first and unconditionally, so a server with no
 * console configured is still a useful one — it can say what to set — rather
 * than a connection that closes with its own error message swallowed.
 *
 * Every domain registers its own write tools behind `config.allowWrites`, so
 * with the flag off they are not merely refused — they are absent from
 * tools/list and cannot be called at all. A refusal still lets a model try,
 * retry, and reason about how to get around it; a tool that does not exist
 * ends the conversation.
 */
export const registerTools = (server: McpServer, client: DriveClient, ctx: ToolContext): void => {
  registerStatusTools(server, client, ctx);
  if (!isConfigured(ctx.config)) return;

  registerSystemTools(server, client, ctx);
  registerStorageTools(server, client, ctx);
  registerDriveTools(server, client, ctx);
  registerLogTools(server, client, ctx);
  registerAccountTools(server, client, ctx);
  registerRequestTool(server, client, ctx.config.allowWrites);
};
