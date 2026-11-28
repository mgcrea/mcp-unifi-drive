import type { DriveClient } from "#/client/drive";
import { parseLogDefinitions, type LogDefinitions } from "#/client/shape";

/**
 * Things the console knows that change only with a Drive release, fetched once
 * and kept.
 *
 * The log definitions are 79 KB of message templates. Fetching them for every
 * `list_logs` call would cost more than the logs themselves, and without them
 * a log entry is an event name and a data bag rather than a sentence.
 */
export type Catalog = {
  /** Undefined when the console would not serve them; logs then fall back to raw data. */
  logDefinitions(): Promise<LogDefinitions | undefined>;
};

export const createCatalog = (client: DriveClient, ttlMs = 3_600_000): Catalog => {
  let cached: { at: number; value: Promise<LogDefinitions | undefined> } | undefined;
  return {
    logDefinitions: () => {
      const now = Date.now();
      if (!cached || now - cached.at > ttlMs) {
        const value = client
          .get<Record<string, unknown>>("v2/systems/log-definitions", { scope: "all" })
          .then(parseLogDefinitions)
          .catch(() => {
            // Forget a failure, so the next call tries again rather than
            // rendering raw data for the next hour.
            cached = undefined;
            return undefined;
          });
        cached = { at: now, value };
      }
      return cached.value;
    },
  };
};
