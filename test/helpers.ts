import { readFileSync } from "node:fs";

import { staticSessionProvider } from "@mgcrea/unifi-protect";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { vi } from "vitest";

import type { Config } from "#/config";
import { createServer } from "#/server";

/**
 * The shape of the injected fetch. Declared explicitly because `vi.fn(async () => …)`
 * infers a zero-argument signature, which makes `mock.calls[0][0]` a type error.
 */
export type FetchLike = (url: unknown, init?: unknown) => Promise<Response>;

export const fetchMock = (impl: FetchLike): ReturnType<typeof vi.fn<FetchLike>> =>
  vi.fn<FetchLike>(impl);

export const calledUrl = (mock: ReturnType<typeof vi.fn<FetchLike>>, n = 0): string =>
  String(mock.mock.calls[n]?.[0]);

export const calledInit = <T = Record<string, unknown>>(
  mock: ReturnType<typeof vi.fn<FetchLike>>,
  n = 0,
): T => mock.mock.calls[n]?.[1] as T;

/**
 * A response body captured from a live UNAS Pro 4 on Drive 4.4.31, with
 * personal details replaced. See test/fixtures/README.md.
 */
export const fixture = <T = Record<string, unknown>>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as T;

export const baseConfig: Config = {
  mode: "local",
  modeSource: "default",
  issues: [],
  baseUrl: "https://192.168.1.2",
  username: "mcp",
  password: "secret",
  verifyTls: false,
  allowWrites: false,
  sessionFile: "/tmp/unifi-drive-test-session.json",
  trustFile: "/tmp/unifi-drive-test-trust.json",
  maxRetries: 0,
};

export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * A fetch that answers from a path -> body table, matched on the path after
 * `/proxy/drive/api/` (or the UniFi OS path), query string ignored. Anything
 * unrouted is a 404, which is what a console answers for an endpoint it lacks.
 */
export const routedFetch = (routes: Record<string, unknown>): ReturnType<typeof fetchMock> =>
  fetchMock(async (url) => {
    const { pathname } = new URL(String(url));
    const key = pathname.replace(/^\/proxy\/drive\/api\//, "");
    return key in routes
      ? jsonResponse(routes[key])
      : jsonResponse({ err: { msg: "Not Found", code: "E_NOT_FOUND" } }, 404);
  });

export const connect = async (
  config: Config,
  fetchImpl: typeof fetch = routedFetch({}) as unknown as typeof fetch,
): Promise<Client> => {
  const { server } = createServer({ config, fetch: fetchImpl, session: staticSessionProvider() });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
};

/** Call a tool and parse its single JSON text block. */
export const callJson = async (
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ data: Record<string, unknown>; isError: boolean }> => {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as { type: string; text: string }[];
  return {
    data: JSON.parse(content[0]!.text) as Record<string, unknown>,
    isError: res.isError === true,
  };
};
