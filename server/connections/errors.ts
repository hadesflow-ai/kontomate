/**
 * A connector's failure: the message is an error code the app translates (error.<code>), status the HTTP status.
 * `temporary`: the same request may work later (no connection, server error, rate limit), so nothing follows from it.
 */
export class ApiError extends Error {
  constructor(message: string, public status = 400, public temporary = false) {
    super(message);
  }
}
