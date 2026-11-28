import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { DriveClient } from "#/client/drive";
import { WritesDisabledError } from "#/client/errors";
import { wrap } from "#/tools/util";

/**
 * Reject anything that is not a plain relative path. The server decides the
 * host and the `/proxy/drive/api` prefix; letting a caller supply either
 * would send the console session somewhere it does not belong.
 */
export const assertSafePath = (path: string): void => {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
    throw new Error("`path` must be a path, not an absolute URL — the server sets the host.");
  }
  if (path.split("/").includes("..")) {
    throw new Error("`path` must not contain `..` segments.");
  }
  // The client re-checks the RESOLVED url, which is what actually stops
  // `%2e%2e` and `\\`; this only gives the plain mistakes a clearer message.
  if (/[?#]/.test(path)) {
    throw new Error("`path` must not carry a query string or fragment — pass `query` instead.");
  }
};

export const registerRequestTool = (
  server: McpServer,
  client: DriveClient,
  allowWrites: boolean,
): void => {
  const methods = allowWrites
    ? (["GET", "POST", "PUT", "PATCH", "DELETE"] as const)
    : (["GET"] as const);

  server.registerTool(
    "unifi_drive_request",
    {
      title: "UniFi Drive: Request",
      description:
        "Escape hatch: call any private Drive API endpoint directly, relative to " +
        "/proxy/drive/api. The path carries the API generation: `v1/...` answers wrapped in " +
        "{err, type, data}, `v2/...` answers bare. This exists because the API is undocumented " +
        "and Ubiquiti moves endpoints between Drive releases — when a wrapped tool starts " +
        "returning 404, this reaches the replacement without waiting for a new version of this " +
        "server. Responses are RAW and unshaped (`v2/systems/log-definitions` alone is 79 KB); " +
        "prefer the wrapped tools, which summarize. " +
        (allowWrites
          ? "Writes are ENABLED, so POST, PUT, PATCH and DELETE are permitted — there is no " +
            "confirmation step here, so check the path before you call it."
          : "Writes are DISABLED: only GET is permitted. Set UNIFI_DRIVE_ALLOW_WRITES=1 to " +
            "allow mutations."),
      inputSchema: z.object({
        path: z
          .string()
          .min(1)
          .describe(
            "Path relative to /proxy/drive/api, without a leading slash, including the API " +
              'generation, e.g. "v2/storage", "v1/systems/info", "v1/snapshots/shared/Public". ' +
              "Not an absolute URL.",
          ),
        method: z.enum(methods).default("GET").describe("HTTP method."),
        query: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            'Query parameters as a flat string map, e.g. {"interval":"900","start":"1795800000"}. ' +
              "Drive times are Unix SECONDS, not milliseconds.",
          ),
        body: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("JSON request body, for POST, PUT and PATCH."),
      }),
      annotations: { readOnlyHint: !allowWrites, destructiveHint: allowWrites },
    },
    async ({ path, method, query, body }) =>
      wrap(async () => {
        // Belt and braces: the enum already excludes writes, but a client could
        // hand-roll a request that skips schema validation entirely.
        if (!allowWrites && method !== "GET") {
          throw new WritesDisabledError(`unifi_drive_request with method ${method}`);
        }
        assertSafePath(path);
        return client.request(method, path, {
          ...(query ? { query } : {}),
          ...(body ? { body } : {}),
        });
      }),
  );
};
