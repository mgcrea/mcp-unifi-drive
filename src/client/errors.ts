/**
 * Errors this server raises.
 *
 * Auth and TLS failures come from `@mgcrea/unifi-protect`, whose session and
 * pinning code is generic UniFi OS despite the package name; their messages
 * never mention Protect, so they are re-exported as they are. API failures are
 * this server's own, because they come from `DriveClient`.
 */
export { ProtectAuthError, ProtectTlsError } from "@mgcrea/unifi-protect";

/** A non-2xx answer from Drive, or a v1 envelope whose `err` was set. */
export class DriveApiError extends Error {
  override readonly name = "DriveApiError";
  readonly status: number;
  /** The request path, so an error names what failed without a stack trace. */
  readonly path: string;
  readonly errors: unknown;

  constructor(message: string, opts: { status: number; path: string; errors?: unknown }) {
    super(message);
    this.status = opts.status;
    this.path = opts.path;
    this.errors = opts.errors;
  }
}

/** Thrown when a write path is reached while UNIFI_DRIVE_ALLOW_WRITES is off. */
export class WritesDisabledError extends Error {
  override readonly name = "WritesDisabledError";

  constructor(what: string) {
    super(
      `${what} is a write operation, but writes are disabled. ` +
        `Set UNIFI_DRIVE_ALLOW_WRITES=1 to register the mutating tools.`,
    );
  }
}
