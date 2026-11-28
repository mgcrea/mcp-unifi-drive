import type { Logger, SessionProvider } from "@mgcrea/unifi-protect";
import { McpServer } from "@modelcontextprotocol/server";

import { BUILD_INFO } from "#/build-info";
import { createCatalog } from "#/client/catalog";
import { DriveClient } from "#/client/drive";
import { apiKeySessionProvider, createConsoleSessionProvider } from "#/client/session";
import { createLazyTransport, type LazyTransport } from "#/client/transport";
import { consoleOrigin, type Config } from "#/config";
import { registerTools } from "#/tools/index";

export const SERVER_NAME = BUILD_INFO.name;
export const SERVER_VERSION = BUILD_INFO.version;
export const USER_AGENT = `mcp-unifi-drive-js/${BUILD_INFO.version}`;

export type CreateServerOptions = {
  config: Config;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Override the session provider (tests, and the interactive login flow). */
  session?: SessionProvider;
};

export type CreatedServer = {
  server: McpServer;
  client: DriveClient;
  session: SessionProvider;
  /** Releases the transport's keep-alive sockets, which hold the event loop open. */
  close: () => Promise<void>;
};

export const createServer = (opts: CreateServerOptions): CreatedServer => {
  const { config } = opts;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  // Built once and shared by the session provider and the client, so the TLS
  // policy is a property of this server's requests rather than of the process.
  // It resolves lazily on the first request: nothing here may open a socket,
  // or an unreachable UNAS becomes a server that never starts.
  let transport: LazyTransport | undefined;
  let fetchImpl: typeof fetch;
  if (opts.fetch) {
    fetchImpl = opts.fetch;
  } else {
    transport = createLazyTransport({ config, ...(opts.logger ? { logger: opts.logger } : {}) });
    fetchImpl = transport.fetch;
  }

  // Cloud mode needs no login: the Site Manager connector authenticates each
  // request from the API key, so the cookie/CSRF handshake is skipped.
  const session =
    opts.session ??
    (config.mode === "cloud" && config.apiKey
      ? apiKeySessionProvider(config.apiKey)
      : createConsoleSessionProvider({
          config,
          fetch: fetchImpl,
          ...(opts.logger ? { logger: opts.logger } : {}),
        }));

  const client = new DriveClient({
    // An unconfigured server still constructs a client, so createServer stays
    // total. No tool that could use it is registered.
    origin: consoleOrigin(config) ?? "https://unconfigured.invalid",
    session,
    maxRetries: config.maxRetries,
    userAgent: USER_AGENT,
    fetch: fetchImpl,
    ...(opts.logger ? { logger: opts.logger } : {}),
  });

  registerTools(server, client, { config, session, catalog: createCatalog(client) });

  return { server, client, session, close: async () => await transport?.close() };
};
