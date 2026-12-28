import { apiErrorCode } from "../db";

/**
 * A connector's failure: the message is an error code the app translates (error.<code>), status the HTTP status.
 * `temporary`: the same request may work later (no connection, server error, rate limit), so nothing follows from it.
 */
export class ApiError extends Error {
  constructor(message: string, public status = 400, public temporary = false) {
    super(message);
  }
}

/**
 * What a failure may tell the user: its code, or the service's own words (refusal() in call.ts). null when nobody planned
 * for it: "Cannot read properties of undefined" is for the log.
 */
export const shownError = (e: unknown): string | null => (e instanceof ApiError ? e.message : apiErrorCode(e));

/** The same for the log: a failure nobody planned for with its place in the code. */
export const loggedError = (e: unknown): string => shownError(e) ?? (e instanceof Error ? e.stack ?? e.message : String(e));
