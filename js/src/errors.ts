/**
 * The one error the library throws for anything that went wrong talking to the API.
 *
 * - `status` is the HTTP status (400, 401, 403, 404, 405, 409, 429, 503, ..., and a 3xx the library refused to
 *   follow), or 200 for an answer whose body isn't JSON. It's `undefined` when there was no HTTP answer: a network
 *   failure, a timeout, a stream close, a missing key.
 * - `closeCode` is the socket's close code when the stream ended on one (4401, 4429, 4408, 1008, 1009, ...), else
 *   `undefined`. A refused connect (HTTP 401 on the upgrade) sets `status` instead.
 * - `message` is the API's own `error` sentence when the body has one. The docs: "Every error body carries
 *   `error`, a sentence saying what happened". On a 403 it says which part isn't on your key.
 * - `body` is the raw body text, untouched, so nothing the API said is lost. On a close, the close reason.
 * - `retryAfter` is the `retry-after` header in seconds on a 429, else `null`.
 * - `cause` is the original error on a network failure, a timeout or a body that isn't JSON.
 *
 * Arguments the library can't use (a param the docs don't name, a missing league) are a `TypeError`, thrown
 * before anything is sent: those are mistakes in the calling code, not answers from the API.
 */
export class OddsFloorError extends Error {
  readonly status: number | undefined;
  readonly closeCode: number | undefined;
  readonly body: string;
  readonly retryAfter: number | null;

  constructor(
    message: string,
    options: { status?: number; closeCode?: number; body?: string; retryAfter?: number | null; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "OddsFloorError";
    this.status = options.status;
    this.closeCode = options.closeCode;
    this.body = options.body ?? "";
    this.retryAfter = options.retryAfter ?? null;
  }
}

/** Builds the error for a refused answer, taking the message from the body's `error` when it's there. */
export function errorFromBody(status: number, body: string, retryAfter: number | null = null): OddsFloorError {
  let message = `HTTP ${status}`;
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (parsed && typeof parsed.error === "string" && parsed.error) message = parsed.error;
  } catch {
    // Not JSON (a proxy's HTML page, say): keep "HTTP <status>" and the raw body.
  }
  return new OddsFloorError(message, { status, body, retryAfter });
}

/** A 3xx is never followed: the key would go with the request to wherever it points. */
export function redirectError(status: number, location: string | null | undefined, body: string, what: string): OddsFloorError {
  const where = location ? ` to ${location}` : "";
  return new OddsFloorError(
    `${what} answered ${status}, a redirect${where}. It isn't followed, so your key never goes to another address: check baseUrl.`,
    { status, body },
  );
}
