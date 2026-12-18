/**
 * A problem with a query, with the character offset in the query it applies to when known
 */
export interface QueryProblem {
  message: string;
  position: number | null;
}

/**
 * An error the API reports to the caller with a specific HTTP status
 */
export class HttpError extends Error {
  constructor(public status: number, message: string, public errors: QueryProblem[] = []) {
    super(message);
  }
}

/**
 * The request (or the query in it) was rejected
 */
export class RequestValidationError extends HttpError {
  constructor(message: string, errors: QueryProblem[] = []) {
    super(400, message, errors);
  }
}

/**
 * The caller didn't present the shared secret
 */
export class UnauthorizedError extends HttpError {
  constructor(message = 'Missing or invalid credentials') {
    super(401, message);
  }
}

/**
 * Too many queries are already running or waiting
 */
export class BusyError extends HttpError {
  constructor(message = 'Too many analytics queries are running, try again shortly') {
    super(503, message);
  }
}

/**
 * The DuckDB instance isn't ready yet (or couldn't be set up)
 */
export class NotReadyError extends HttpError {
  constructor(message = 'The analytics catalog is not available yet') {
    super(503, message);
  }
}

/**
 * The caller went away before the response (e.g. the page sent a newer query to validate), so the
 * work for it was stopped. Nothing is sent: there is no one to send it to. 499 is the status
 * nginx uses for this.
 */
export class RequestCancelledError extends HttpError {
  constructor() {
    super(499, 'The request was cancelled');
  }
}

/**
 * The query needed more memory than the service allows. It is reported as a failure of the
 * service, but with a message saying what the caller can do about it.
 */
export class QueryOutOfMemoryError extends HttpError {
  constructor() {
    super(500, 'The query needed more memory than the analytics query service allows. Filter or aggregate it to use less.');
  }
}

/**
 * The query ran past the time limit and was interrupted
 */
export class QueryTimeoutError extends HttpError {
  constructor(timeoutMs: number) {
    super(408, `The query was stopped after running for ${timeoutMs / 1000} seconds`);
  }
}
