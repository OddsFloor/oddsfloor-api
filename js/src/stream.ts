// The WebSocket stream: `wss://api.oddsfloor.com/v1/feed/ws`, following the "WebSocket" section of the public
// docs (https://oddsfloorapi.com/api-docs).

import WebSocket from "ws";
import { OddsFloorError, errorFromBody, redirectError } from "./errors.js";
import type { Frame, Subscription } from "./types.js";

// "Subscribe (up to 20 per socket, 3 sockets per key, 30 messages per socket per 10 seconds)". This stream
// sends one message per subscription when a socket opens and nothing else, so 20 at most per socket stays
// under the 30. Sockets per key can't be counted from here: a fourth one on a key is closed with 4429.
export const MAX_SUBSCRIPTIONS = 20;

// The fields a subscribe takes, from the docs. Anything else is a typo, caught before it's sent; `extra` is the
// way to send a field the docs add later.
const SUBSCRIBE_FIELDS = ["channel", "league", "leagues", "markets", "books", "stamps", "links", "state"];
// The ones that are lists: "`league` can be one league, a comma list (`"nhl,ncaab"`) or `leagues` as an array;
// `markets` and `books` can be arrays or comma lists".
const LIST_FIELDS = ["league", "leagues", "markets", "books"];

// Timings, in milliseconds. Not public: tests shorten them.
export const timing = {
  // "We send a WebSocket ping every 30 seconds." `ws` answers each ping on its own. Two and a half pings'
  // worth of silence means the connection is dead without having said so, and it's dropped and reopened.
  silence: 75_000,
  // Reconnects back off with full jitter: a random wait from 0 up to `firstBackoff`, then up to twice that,
  // and so on, never more than `maxBackoff`. Random, so clients don't all come back in the same instant.
  firstBackoff: 500,
  maxBackoff: 30_000,
  // The backoff starts over only once a connection has stayed up this long. Not on `hello` or `snapshot`: a
  // server that accepts, answers and drops at once would then be asked again at full speed, forever.
  stable: 60_000,
  random: Math.random,
};

// While more frames than this wait for you, the socket stops reading. The API then holds frames back and merges
// them: "Once there's room you get what you missed as one ordinary `changes` frame, each price once, at its
// latest." That beats queueing them here without end. Reading starts again once you're down to `LOW_WATER`.
const HIGH_WATER = 64;
const LOW_WATER = 16;

// Close codes that end the loop. Every 4000-4999 code is the API telling this client something about its key
// or its use, so it's thrown, never retried. 1008 (a policy) and 1009 (a frame too big) won't get better by
// asking again either. Every other close is reconnected: 1001 ("If the socket service itself restarts ...
// reconnect and subscribe again"), 1012 ("this key's plan changed, reconnect"), and 1006 or a dead connection.
const CLOSE_MEANINGS: Record<number, string> = {
  1008: "the socket was closed for breaking a policy (close 1008)",
  1009: "a frame was too big to take (close 1009)",
  4401: "the key was refused: wrong, replaced, revoked, turned off or past its end date",
  4429: "too many sockets on this key (3 at most), or more than 30 messages in 10 seconds",
  4408: "this client fell too far behind. Subscribe to fewer leagues, or set markets and books",
};

function endsTheLoop(code: number): boolean {
  return code === 1008 || code === 1009 || (code >= 4000 && code <= 4999);
}

export interface FeedStreamOptions {
  url: string;
  apiKey: string;
  subscriptions: Subscription[];
  /** Milliseconds for the opening handshake. */
  timeoutMs: number;
  userAgent: string;
}

// One list field, trimmed. `league` given as an array goes out as the docs' comma list; `leagues`, `markets` and
// `books` keep the kind they were given (array or comma string), since the docs take both.
function cleanList(name: string, value: unknown, index: number): string | string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
  if (items === null) throw new TypeError(`Subscription ${index + 1}: ${name} is a string or an array of strings.`);
  const parts = items.map((item) => String(item).trim()).filter((item) => item !== "");
  if (parts.length === 0) throw new TypeError(`Subscription ${index + 1}: ${name} is empty. Leave it out to get every one.`);
  return Array.isArray(value) && name !== "league" ? parts : parts.join(",");
}

function subscribeMessage(subscription: Subscription, index: number): string {
  if (!subscription || typeof subscription !== "object" || Array.isArray(subscription)) {
    throw new TypeError(`Subscription ${index + 1} isn't an object like { league: "nba" }.`);
  }
  const { op, extra, ...given } = subscription as Record<string, unknown>;
  if (op !== undefined && op !== "subscribe") {
    // Sent as a subscribe, an unsubscribe would do the opposite of what it says.
    throw new TypeError(`Subscription ${index + 1} has op ${JSON.stringify(op)}. stream() sends subscribes only: leave op out.`);
  }
  const fields: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(given)) {
    if (!SUBSCRIBE_FIELDS.includes(name)) {
      throw new TypeError(`A subscribe doesn't take "${name}". It takes: ${SUBSCRIBE_FIELDS.join(", ")}, extra.`);
    }
    if (value === undefined) continue;
    fields[name] = LIST_FIELDS.includes(name) ? cleanList(name, value, index) : value;
  }
  if (extra !== undefined && extra !== null) {
    if (typeof extra !== "object" || Array.isArray(extra)) {
      throw new TypeError(`Subscription ${index + 1}: extra is an object of fields, like { extra: { newField: true } }.`);
    }
    for (const [name, value] of Object.entries(extra as Record<string, unknown>)) {
      if (name === "op" || SUBSCRIBE_FIELDS.includes(name)) {
        throw new TypeError(`Subscription ${index + 1}: ${name} can't go in extra. ${name === "op" ? "stream() sends subscribes only." : "Pass it directly."}`);
      }
      fields[name] = value;
    }
  }
  return JSON.stringify({ op: "subscribe", ...fields });
}

/**
 * The frames of one socket, as an async iterator. Each frame is yielded as the API sent it (parsed JSON).
 *
 * The socket opens on the first `next()` (the first turn of `for await`). On a 1001, a 1012, a dropped or
 * silent connection, it reconnects and subscribes again; the API then sends `subscribed` and a fresh
 * `snapshot`, which replaces your copy. A refused connect (HTTP 401, or a redirect, which is never followed),
 * any 4xxx close (4401, 4429, 4408), 1008, 1009 and a frame that isn't JSON end the loop with an
 * `OddsFloorError`. `close()`, or leaving the loop, closes the socket.
 */
export class FeedStream implements AsyncIterableIterator<Frame> {
  readonly #url: string;
  readonly #headers: Record<string, string>;
  readonly #messages: string[];
  readonly #handshakeMs: number;

  #ws: WebSocket | null = null;
  #started = false;
  #ended = false;
  #failure: Error | null = null;
  #queue: Frame[] = [];
  #waiting: { resolve: (result: IteratorResult<Frame>) => void; reject: (error: unknown) => void } | null = null;
  #paused = false;
  #attempt = 0;
  #openedAt: number | null = null;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #silenceTimer: ReturnType<typeof setTimeout> | null = null;
  #refused: { status: number; body: string; retryAfter: number | null; location: string | undefined } | null = null;

  constructor(options: FeedStreamOptions) {
    const subscriptions = options.subscriptions;
    if (subscriptions.length === 0) throw new TypeError("stream() needs at least one subscription.");
    if (subscriptions.length > MAX_SUBSCRIPTIONS) {
      throw new TypeError(`One socket takes up to ${MAX_SUBSCRIPTIONS} subscriptions; this has ${subscriptions.length}.`);
    }
    // Written once, so a reconnect sends exactly what the first connect sent.
    this.#messages = subscriptions.map(subscribeMessage);
    this.#url = options.url;
    // "Sign in with the `x-api-key` header on the connect." The first-message `auth` op is for clients that
    // can't set headers (a browser); Node can, so this never sends it.
    this.#headers = { "x-api-key": options.apiKey, "user-agent": options.userAgent };
    this.#handshakeMs = options.timeoutMs;
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  next(): Promise<IteratorResult<Frame>> {
    if (!this.#started && !this.#ended) {
      this.#started = true;
      this.#connect();
    }
    const frame = this.#queue.shift();
    if (frame !== undefined) {
      this.#resumeIfDrained();
      return Promise.resolve({ value: frame, done: false });
    }
    if (this.#failure) {
      const failure = this.#failure;
      this.#failure = null;
      return Promise.reject(failure);
    }
    if (this.#ended) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve, reject) => {
      this.#waiting = { resolve, reject };
    });
  }

  /** Leaving a `for await` loop early closes the socket. */
  return(): Promise<IteratorResult<Frame>> {
    this.close();
    return Promise.resolve({ value: undefined, done: true });
  }

  /** Closes the socket for good. The loop ends after it. */
  close(): void {
    if (this.#ended && !this.#ws) return;
    this.#ended = true;
    this.#queue = [];
    this.#clearTimers();
    this.#shut();
    this.#wake();
  }

  // Closes the open socket, if any, and forgets it: its own close event then finds nothing to do.
  #shut(): void {
    const ws = this.#ws;
    this.#ws = null;
    if (!ws) return;
    if (ws.readyState === WebSocket.OPEN) {
      if (this.#paused) ws.resume();
      ws.close(1000);
    } else {
      ws.terminate();
    }
  }

  #connect(): void {
    this.#refused = null;
    this.#openedAt = null;
    const ws = new WebSocket(this.#url, {
      headers: this.#headers,
      handshakeTimeout: this.#handshakeMs,
      // Never follow a redirect: the key header would go to wherever it points. A 3xx is refused below.
      followRedirects: false,
      // No cap on a frame. `ws` takes 0 as "no limit" (its default is 100 MiB), and one snapshot of several big
      // leagues with every market can be more than that. A capped frame would close the socket with 1009.
      maxPayload: 0,
    });
    this.#ws = ws;
    this.#paused = false;

    // "A wrong key there is refused with HTTP `401` before the socket opens." and "A connect when we're full
    // gets HTTP `503`: try again." The body is read first so the error carries the API's own sentence.
    ws.on("unexpected-response", (_request, response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        if (ws !== this.#ws) return;
        const header = response.headers["retry-after"];
        const seconds = Number(Array.isArray(header) ? header[0] : header);
        this.#refused = {
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
          retryAfter: header !== undefined && Number.isFinite(seconds) ? seconds : null,
          location: response.headers.location,
        };
        ws.terminate();
      });
      response.on("error", () => ws.terminate());
    });

    ws.on("open", () => {
      this.#openedAt = Date.now();
      for (const message of this.#messages) ws.send(message);
      this.#watchSilence();
    });

    ws.on("ping", () => this.#watchSilence());

    ws.on("message", (data: WebSocket.RawData) => {
      if (ws !== this.#ws) return;
      this.#watchSilence();
      const text = data.toString();
      let frame: Frame;
      try {
        frame = JSON.parse(text) as Frame;
      } catch (error) {
        // Every frame the docs describe is JSON. Anything else means this isn't the API's socket, or it's broken:
        // say so rather than skip it, since a skipped `changes` frame would leave a Board wrong without a word.
        const start = JSON.stringify(text.slice(0, 80));
        this.#fail(new OddsFloorError(`The socket sent a frame that isn't JSON. It starts ${start}.`, { body: text, cause: error }));
        return;
      }
      this.#push(frame, ws);
    });

    // `ws` always follows an error with a close, and the close decides what happens next.
    ws.on("error", () => {});

    ws.on("close", (code: number, reason: Buffer) => this.#closed(ws, code, reason.toString("utf8")));
  }

  #closed(ws: WebSocket, code: number, reason: string): void {
    if (ws !== this.#ws) return;
    this.#ws = null;
    this.#clearTimers();
    // The backoff starts over only after a connection that stayed up a good while.
    if (this.#openedAt !== null && Date.now() - this.#openedAt >= timing.stable) this.#attempt = 0;
    this.#openedAt = null;
    if (this.#ended) {
      this.#wake();
      return;
    }
    const refused = this.#refused;
    if (refused) {
      // The connect was answered over HTTP, not with a socket. 503 (and any 5xx) is "try again"; anything else
      // (401 for a wrong key, a 3xx redirect) won't get better by asking again.
      if (refused.status >= 300 && refused.status < 400) {
        this.#fail(redirectError(refused.status, refused.location, refused.body, `The socket connect to ${this.#url}`));
      } else if (refused.status >= 500) {
        this.#reconnect();
      } else {
        this.#fail(errorFromBody(refused.status, refused.body, refused.retryAfter));
      }
      return;
    }
    if (endsTheLoop(code)) {
      const meaning = CLOSE_MEANINGS[code] ?? `the socket was closed with code ${code}`;
      // 1009 always says the frame was too big; the others lead with the API's own reason when it gives one.
      const message = code === 1009 ? (reason ? `${meaning}: ${reason}` : meaning) : reason || meaning;
      this.#fail(new OddsFloorError(message, { closeCode: code, body: reason }));
      return;
    }
    this.#reconnect();
  }

  // Full jitter: a random wait from 0 to firstBackoff * 2^attempt, capped at maxBackoff.
  #reconnect(): void {
    const ceiling = Math.min(timing.maxBackoff, timing.firstBackoff * 2 ** Math.min(this.#attempt, 30));
    this.#attempt += 1;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      if (!this.#ended) this.#connect();
    }, timing.random() * ceiling);
  }

  #push(frame: Frame, ws: WebSocket): void {
    if (this.#ended) return;
    if (this.#waiting && this.#queue.length === 0) {
      const waiting = this.#waiting;
      this.#waiting = null;
      waiting.resolve({ value: frame, done: false });
      return;
    }
    this.#queue.push(frame);
    if (!this.#paused && this.#queue.length >= HIGH_WATER) {
      this.#paused = true;
      ws.pause();
      // A paused socket reads no pings either, so silence while paused says nothing about the connection.
      this.#stopSilence();
    }
  }

  #resumeIfDrained(): void {
    if (this.#paused && this.#queue.length <= LOW_WATER && this.#ws) {
      this.#paused = false;
      this.#ws.resume();
      this.#watchSilence();
    }
  }

  // Ends the loop with an error. Frames already queued still come first; the socket, if still open, is closed.
  #fail(error: Error): void {
    this.#ended = true;
    this.#failure = error;
    this.#clearTimers();
    this.#shut();
    this.#wake();
  }

  // Hands the waiting `next()` its answer once the loop can't get another frame: the error, or the end.
  #wake(): void {
    const waiting = this.#waiting;
    if (!waiting || this.#queue.length > 0) return;
    this.#waiting = null;
    if (this.#failure) {
      const failure = this.#failure;
      this.#failure = null;
      waiting.reject(failure);
    } else {
      waiting.resolve({ value: undefined, done: true });
    }
  }

  #watchSilence(): void {
    this.#stopSilence();
    if (this.#paused) return;
    const ws = this.#ws;
    this.#silenceTimer = setTimeout(() => ws?.terminate(), timing.silence);
  }

  #stopSilence(): void {
    if (this.#silenceTimer) clearTimeout(this.#silenceTimer);
    this.#silenceTimer = null;
  }

  #clearTimers(): void {
    this.#stopSilence();
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }
}
