/** An error with an HTTP status and a stable code; the app server turns it into `{ error: { code, message } }`. */
export class HttpError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly details?: unknown) {
    super(message);
    this.name = 'HttpError';
  }
}

export const datastoreUnavailable = () =>
  new HttpError(503, 'datastore_unavailable', 'Your database is not reachable right now. Check that it is running and that our server IP is allowed, then try again.');
