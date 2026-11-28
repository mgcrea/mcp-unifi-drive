import { z } from "zod";

import {
  DriveApiError,
  ProtectAuthError,
  ProtectTlsError,
  WritesDisabledError,
} from "#/client/errors";

export type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/**
 * Compact, not pretty-printed: indentation adds 19-41% to every response and no
 * model needs it.
 */
export const ok = (data: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data ?? { ok: true }) }],
});

export const fail = (message: string, extra?: unknown): ToolResult => ({
  content: [
    {
      type: "text",
      text: JSON.stringify({ error: message, ...(extra ? { details: extra } : {}) }),
    },
  ],
  isError: true,
});

/** Render a thrown value as a tool error, preserving upstream detail. */
export const toFailure = (err: unknown): ToolResult => {
  if (err instanceof DriveApiError) {
    return fail(err.message, { status: err.status, path: err.path, errors: err.errors });
  }
  if (err instanceof ProtectAuthError) {
    return fail(err.message, err.needsTwoFactor ? { needsTwoFactor: true } : undefined);
  }
  if (err instanceof ProtectTlsError || err instanceof WritesDisabledError) {
    return fail(err.message);
  }
  if (err instanceof Error) {
    // A timeout surfaces as a bare DOMException name; say what it means.
    if (err.name === "TimeoutError") {
      return fail(
        "The console did not answer within 20 seconds. Check that the UNAS is up and reachable.",
      );
    }
    return fail(err.message);
  }
  return fail("Unknown error", err);
};

/** Run a tool body, JSON-formatting the result and turning errors into a tool error. */
export const wrap = async <T>(fn: () => Promise<T>): Promise<ToolResult> => {
  try {
    return ok(await fn());
  } catch (err) {
    return toFailure(err);
  }
};

const RELATIVE =
  /^(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|weeks?)(?:\s+ago)?$/i;

const UNIT_SECONDS: Record<string, number> = { m: 60, h: 3600, d: 86_400, w: 604_800 };

/**
 * A time expression -> Unix SECONDS, which is what Drive's `after`, `before`,
 * `start` and `end` take. (Protect takes milliseconds; Drive does not, and a
 * millisecond value here is a date in the year 58000 that silently matches
 * nothing.) Accepts ISO 8601, "24h" / "7d ago", "now", and a bare number in
 * either seconds or milliseconds, told apart by size.
 */
export const toEpochSeconds = (value: string, now = Date.now()): number => {
  const text = value.trim();
  if (text === "" || text.toLowerCase() === "now") return Math.floor(now / 1000);
  const rel = RELATIVE.exec(text);
  if (rel) {
    const unit = rel[2]!.toLowerCase()[0]!;
    return Math.floor(now / 1000 - Number(rel[1]) * UNIT_SECONDS[unit]!);
  }
  // Nine digits or more is an epoch; a shorter number ("2026") is left to
  // Date.parse, which reads it as a year rather than as 1970.
  if (/^\d{9,}$/.test(text)) {
    const n = Number(text);
    return text.length >= 13 ? Math.floor(n / 1000) : n;
  }
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) {
    throw new Error(
      `Could not read "${value}" as a time. Use ISO 8601 ("2026-11-20T00:00:00Z"), a relative ` +
        `expression ("24h", "7d ago"), or "now".`,
    );
  }
  return Math.floor(parsed / 1000);
};

export const timeArg = (role: string) =>
  z
    .string()
    .optional()
    .describe(
      `${role} ISO 8601 ("2026-11-20T00:00:00Z"), a relative expression ("24h", "7d ago"), or ` +
        `"now".`,
    );

export const confirmArg = z
  .literal(true)
  .describe("Must be true. Explicit acknowledgement that this changes the UNAS's state.");

export const driveArg = z
  .string()
  .min(1)
  .describe(
    'A drive\'s name or id, from unifi_drive_list_drives — e.g. "Shared_Drive". Names match ' +
      "case-insensitively. A personal drive is named after its owner's username, and also " +
      'matches the owner\'s full name, e.g. "Alex Doe".',
  );

/**
 * One path segment from a caller-supplied id. `encodeURIComponent` leaves `.`
 * and `..` as they are, so `slot: ".."` would turn
 * `v2/storage/disks/../smart-tests` into a different endpoint.
 */
export const segment = (value: string): string => {
  if (value === "." || value === "..") throw new Error(`"${value}" is not a valid id.`);
  return encodeURIComponent(value);
};
