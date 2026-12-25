import { OddsFloorError, errorFromBody, redirectError } from "./errors.js";
import { FeedStream } from "./stream.js";
import { VERSION } from "./version.js";
import type {
  BooksBody,
  DepthBody,
  DepthEventBody,
  DepthLeagueBody,
  EventOddsBody,
  EventsBody,
  HistoryBody,
  InjuriesBody,
  LeaguesBody,
  LiveBody,
  Me,
  OddsAnswer,
  OddsBody,
  ScoresBody,
  Subscription,
  UptimeBody,
} from "./types.js";

export const DEFAULT_BASE_URL = "https://api.oddsfloor.com";

export interface ClientOptions {
  /** Falls back to the `ODDSFLOOR_KEY` environment variable. Keep your key server-side. */
  apiKey?: string;
  /** Defaults to https://api.oddsfloor.com. */
  baseUrl?: string;
  /**
   * Milliseconds a request may go with no bytes arriving: waiting for the answer to start, or between two pieces
   * of its body. A big league that keeps arriving isn't cut off. Also the socket's opening handshake. Defaults
   * to 30000.
   */
  timeoutMs?: number;
  /**
   * On a 429, wait what `retry-after` says (60 seconds at most: the docs' minute resets 60 seconds after it
   * starts) and ask once more. Defaults to true, so a call can take up to a minute longer. False throws the 429
   * at once.
   */
  retryOn429?: boolean;
}

type List = string | string[];

/** A query value passed through `extra`. An array goes out as the docs' comma list. */
export type ExtraValue = string | number | boolean | readonly (string | number)[] | null | undefined;

/**
 * Every method takes `extra`: query params the docs add after this release, sent as given
 * (`{ extra: { newParam: "x" } }` adds `newParam=x`). A name the method already takes is an error: pass it
 * directly.
 */
export interface ExtraParams {
  extra?: Record<string, ExtraValue>;
}

export interface EventsParams extends ExtraParams {
  /** `nba` or `["nba", "nhl"]`. */
  league?: List;
  /** `upcoming`, `started` or `all` (the API's default). */
  status?: string;
}

export interface OddsParams extends ExtraParams {
  markets?: List;
  books?: List;
  /** Adds `checkedAt` and `changedAt` to every price. */
  stamps?: boolean;
  /** Adds `playerKey` to every price. */
  names?: boolean;
  /** Adds `link` to every price. */
  links?: boolean;
  /** With `links`: the US state the links are for, as its two-letter code. */
  state?: string;
  /** `0` first, then the `version` you got. See `oddsChanges()`, which keeps it for you. */
  since?: string | number;
}

export interface EventOddsParams extends ExtraParams {
  markets?: List;
  books?: List;
  stamps?: boolean;
  names?: boolean;
  state?: string;
}

export interface HistoryParams extends ExtraParams {
  markets?: List;
  books?: List;
  /** Keeps the newest N. The API's default is 5000, its max 50000. */
  limit?: number;
}

export interface LiveParams extends ExtraParams {
  league?: List;
  books?: List;
  markets?: List;
  stamps?: boolean;
  links?: boolean;
  state?: string;
}

export interface ScoresParams extends ExtraParams {
  league?: List;
  eventId?: List;
}

export interface InjuriesParams extends ExtraParams {
  league?: List;
  team?: string;
}

export interface DepthParams extends ExtraParams {
  /** Required unless you give `eventId`. */
  league?: List;
  /** One game: calls `/v1/feed/depth/{eventId}` instead of the league route. */
  eventId?: string;
  markets?: List;
  /** `novig`, `prophetx`, `kalshi`. */
  books?: List;
}

export interface UptimeParams extends ExtraParams {
  books?: List;
}

export interface OddsChangesParams extends OddsParams {
  /** Seconds between asks. Defaults to 1: the docs say the same league ask within 1 second can come back as the same body. */
  interval?: number;
}

// How each query param is written. A "list" takes a string or an array and is sent as the docs' comma list;
// a "flag" is a boolean the docs take as `1`; "text" is sent as given. The order here is the order in the URL.
type Kind = "list" | "flag" | "text";
type Spec = Record<string, Kind>;

const EVENTS: Spec = { league: "list", status: "text" };
const ODDS: Spec = { markets: "list", books: "list", stamps: "flag", names: "flag", links: "flag", state: "text", since: "text" };
// The docs, one-game route: "Params: markets, books, stamps, names (same as above), and state." It sends links on its own.
const EVENT_ODDS: Spec = { markets: "list", books: "list", stamps: "flag", names: "flag", state: "text" };
const HISTORY: Spec = { markets: "list", books: "list", limit: "text" };
const LIVE: Spec = { league: "list", books: "list", markets: "list", stamps: "flag", links: "flag", state: "text" };
const SCORES: Spec = { league: "list", eventId: "list" };
const INJURIES: Spec = { league: "list", team: "text" };
const DEPTH: Spec = { markets: "list", books: "list" };
const UPTIME: Spec = { books: "list" };
// me, books and leagues take no params; `extra` is still there for one the docs add.
const NONE: Spec = {};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The longest wait on a 429. The docs: "Your 300 a minute is counted from your first request: the minute starts
// then, and resets 60 seconds later." So no honest `retry-after` is longer, and a bigger one isn't waited out.
const MAX_RETRY_WAIT_MS = 60_000;

// setTimeout's limit: a longer timer fires at once, with a warning.
const MAX_TIMER_MS = 2 ** 31 - 1;

function encodeList(name: string, value: unknown): string {
  const items = Array.isArray(value) ? value : String(value).split(",");
  const parts = items.map((item) => String(item).trim()).filter((item) => item !== "");
  if (parts.length === 0) {
    throw new TypeError(`${name} is empty. Leave it out to get every one.`);
  }
  // Each item is encoded on its own and the commas stay bare, as the docs write them. That matters for
  // market names like `points+rebounds+assists`: a bare `+` in a query reads as a space.
  return parts.map(encodeURIComponent).join(",");
}

/**
 * Builds `a=1&b=x,y` from params, in the spec's order, leaving out what's unset. Unknown names are an error: a
 * typo would otherwise be dropped by the API and cost a whole league. `extra` is the way past that for a param
 * the docs add later: its names go out as given, after the rest. `taken` names the method's other arguments
 * (`league`, `eventId`), which `extra` can't send a second time either.
 */
export function buildQuery(method: string, spec: Spec, params: Record<string, unknown> = {}, taken: string[] = []): string {
  const { extra, ...known } = params;
  for (const name of Object.keys(known)) {
    if (!(name in spec)) {
      throw new TypeError(`${method}() doesn't take "${name}". It takes: ${[...Object.keys(spec), "extra"].join(", ")}.`);
    }
  }
  const out: string[] = [];
  for (const [name, kind] of Object.entries(spec)) {
    const value = known[name];
    if (value === undefined || value === null) continue;
    if (kind === "flag") {
      if (value === false || value === 0) continue;
      if (value !== true && value !== 1) throw new TypeError(`${method}(): ${name} is true or false.`);
      out.push(`${name}=1`);
    } else if (kind === "list") {
      out.push(`${name}=${encodeList(name, value)}`);
    } else {
      // one value only (team, state, status, since): a list would go out as "a,b", a name nobody has. Python refuses it
      // the same way (client.py, one-name params)
      if (typeof value !== "string" && typeof value !== "number") throw new TypeError(`${method}(): ${name} is one value, a string.`);
      // `since: 0` has to go out as `since=0`, so this tests for null and undefined only, never falsiness.
      out.push(`${name}=${encodeURIComponent(String(value))}`);
    }
  }
  out.push(...extraQuery(method, spec, extra, taken));
  return out.join("&");
}

function extraQuery(method: string, spec: Spec, extra: unknown, taken: string[]): string[] {
  if (extra === undefined || extra === null) return [];
  if (typeof extra !== "object" || Array.isArray(extra)) {
    throw new TypeError(`${method}(): extra is an object of query params, like { extra: { newParam: "x" } }.`);
  }
  const out: string[] = [];
  for (const [name, value] of Object.entries(extra as Record<string, unknown>)) {
    if (name in spec || taken.includes(name)) {
      throw new TypeError(`${method}(): ${name} is one of its own params. Pass it directly, not in extra.`);
    }
    if (name === "") throw new TypeError(`${method}(): a name in extra is empty.`);
    if (value === undefined || value === null) continue;
    // As given: the value's own text, encoded. An array is the docs' comma list, as every list param is.
    const text = Array.isArray(value) ? encodeList(name, value) : encodeURIComponent(String(value));
    out.push(`${encodeURIComponent(name)}=${text}`);
  }
  return out;
}

function required(method: string, name: string, value: unknown): void {
  const empty = value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
  if (empty) throw new TypeError(`${method}() needs ${name}.`);
}

function parseRetryAfter(header: string | null): number | null {
  if (header === null) return null;
  // The docs: "`retry-after` says how many seconds until your minute resets."
  const seconds = Number(header.trim());
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/**
 * The OddsFloor odds API client. One method per public route; each returns the API's own JSON, untouched.
 *
 * Keep your key server-side. Don't put it in a web page or a public repo.
 */
export class Client {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly retryOn429: boolean;
  readonly #apiKey: string;

  constructor(options: ClientOptions | string = {}) {
    const opts: ClientOptions = typeof options === "string" ? { apiKey: options } : options;
    if ("timeout" in opts) {
      // The old option was seconds for the whole request. It's gone rather than read two ways.
      throw new TypeError("The option is timeoutMs, not timeout: milliseconds with no bytes arriving, like { timeoutMs: 30000 }.");
    }
    const apiKey = opts.apiKey ?? process.env.ODDSFLOOR_KEY;
    if (!apiKey) {
      throw new OddsFloorError("No API key. Pass { apiKey } or set the ODDSFLOOR_KEY environment variable.");
    }
    const timeoutMs = opts.timeoutMs ?? 30_000;
    if (!(typeof timeoutMs === "number" && timeoutMs > 0 && timeoutMs <= MAX_TIMER_MS)) {
      throw new TypeError(`timeoutMs is a number of milliseconds above 0, up to ${MAX_TIMER_MS}.`);
    }
    const retryOn429 = opts.retryOn429 ?? true;
    if (typeof retryOn429 !== "boolean") throw new TypeError("retryOn429 is true or false.");
    const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    if (!/^https?:\/\//.test(baseUrl)) throw new TypeError("baseUrl starts with https:// (or http://).");
    this.#apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
    this.retryOn429 = retryOn429;
  }

  /** `GET` one route. Every route is a `GET`: the API answers anything else with a 405. */
  async #get<T>(path: string, query = ""): Promise<T> {
    const url = `${this.baseUrl}${path}${query ? `?${query}` : ""}`;
    const what = `GET ${this.baseUrl}${path}`;
    // One wait on a 429, as long as `retry-after` says up to a minute, then one more try. A second 429, one
    // without `retry-after`, or any 429 with `retryOn429: false`, is thrown. No other status is retried.
    for (let attempt = 0; ; attempt++) {
      const { status, headers, text } = await this.#request(url, what);
      if (status >= 300 && status < 400) throw redirectError(status, headers.get("location"), text, what);
      if (status >= 200 && status < 300) {
        try {
          return JSON.parse(text) as T;
        } catch (error) {
          const start = JSON.stringify(text.slice(0, 80));
          throw new OddsFloorError(`${what} answered ${status} with a body that isn't JSON. It starts ${start}.`, { status, body: text, cause: error });
        }
      }
      const retryAfter = parseRetryAfter(headers.get("retry-after"));
      if (status === 429 && attempt === 0 && this.retryOn429 && retryAfter !== null) {
        await sleep(Math.min(retryAfter * 1000, MAX_RETRY_WAIT_MS));
        continue;
      }
      throw errorFromBody(status, text, retryAfter);
    }
  }

  // One request and its whole body. The timer is an idle timer: it starts over when the answer starts and on
  // every piece of the body, so a big league that keeps arriving is never cut off, and a stalled one is.
  async #request(url: string, what: string): Promise<{ status: number; headers: Headers; text: string }> {
    const controller = new AbortController();
    const ms = this.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const restart = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new DOMException(`no bytes for ${ms} ms`, "TimeoutError")), ms);
    };
    try {
      restart();
      const res = await fetch(url, {
        method: "GET",
        headers: {
          "x-api-key": this.#apiKey,
          // The docs: "Send `Accept-Encoding: gzip`, since a whole league with props is tens of MB before it's
          // compressed." fetch decodes the gzip body for us.
          "accept-encoding": "gzip",
          accept: "application/json",
          "user-agent": `oddsfloor-js/${VERSION}`,
        },
        // Never follow a redirect: fetch would send the key on to wherever it points. #get refuses the 3xx.
        redirect: "manual",
        signal: controller.signal,
      });
      const chunks: Uint8Array[] = [];
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          restart();
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
      }
      return { status: res.status, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") };
    } catch (error) {
      if (controller.signal.aborted) {
        throw new OddsFloorError(`${what} timed out: no bytes arrived for ${ms} ms.`, { cause: controller.signal.reason });
      }
      // fetch says "fetch failed" and keeps the reason (refused, reset, DNS) in its own cause.
      const reason = (error as { cause?: { message?: unknown } })?.cause?.message ?? (error as Error)?.message ?? String(error);
      throw new OddsFloorError(`${what} failed: ${String(reason)}`, { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  /** `GET /v1/feed/me`: your key's name, last four characters, rate limit and the date it's good through. */
  me(params: ExtraParams = {}): Promise<Me> {
    return this.#get("/v1/feed/me", buildQuery("me", NONE, params as Record<string, unknown>));
  }

  /** `GET /v1/feed/books`: every book served in the last 7 days, with the key to use in `books` filters. */
  books(params: ExtraParams = {}): Promise<BooksBody> {
    return this.#get("/v1/feed/books", buildQuery("books", NONE, params as Record<string, unknown>));
  }

  /** `GET /v1/feed/leagues`: leagues on the board right now, with game counts. */
  leagues(params: ExtraParams = {}): Promise<LeaguesBody> {
    return this.#get("/v1/feed/leagues", buildQuery("leagues", NONE, params as Record<string, unknown>));
  }

  /** `GET /v1/feed/events`: games, with id, league, start time, teams and status. */
  events(params: EventsParams = {}): Promise<EventsBody> {
    return this.#get("/v1/feed/events", buildQuery("events", EVENTS, params as Record<string, unknown>));
  }

  /**
   * `GET /v1/feed/odds?league=`: current prices for every upcoming game in a league (or a list of leagues).
   * A whole league with every market is tens of MB, so filter with `markets` and `books` when you can.
   * Without `since` the answer is always the whole league; with it, it can be only what changed.
   */
  odds(league: List, params?: Omit<OddsParams, "since"> & { since?: undefined }): Promise<OddsBody>;
  odds(league: List, params: OddsParams): Promise<OddsAnswer>;
  odds(league: List, params: OddsParams = {}): Promise<OddsAnswer> {
    required("odds", "a league", league);
    const query = buildQuery("odds", ODDS, params as Record<string, unknown>, ["league"]);
    return this.#get("/v1/feed/odds", `league=${encodeList("league", league)}${query ? `&${query}` : ""}`);
  }

  /** `GET /v1/feed/odds/{eventId}`: one upcoming game, whole. A game that has started answers 409. */
  eventOdds(eventId: string, params: EventOddsParams = {}): Promise<EventOddsBody> {
    required("eventOdds", "an eventId", eventId);
    const query = buildQuery("eventOdds", EVENT_ODDS, params as Record<string, unknown>, ["eventId"]);
    return this.#get(`/v1/feed/odds/${encodeURIComponent(eventId)}`, query);
  }

  /** `GET /v1/feed/history/{eventId}`: the prices we stored for one game, oldest first. */
  history(eventId: string, params: HistoryParams = {}): Promise<HistoryBody> {
    required("history", "an eventId", eventId);
    const query = buildQuery("history", HISTORY, params as Record<string, unknown>, ["eventId"]);
    return this.#get(`/v1/feed/history/${encodeURIComponent(eventId)}`, query);
  }

  /** `GET /v1/feed/live`: in-play prices, one entry per book per game. */
  live(params: LiveParams = {}): Promise<LiveBody> {
    return this.#get("/v1/feed/live", buildQuery("live", LIVE, params as Record<string, unknown>));
  }

  /** `GET /v1/feed/scores` (add-on): live score and clock. */
  scores(params: ScoresParams = {}): Promise<ScoresBody> {
    return this.#get("/v1/feed/scores", buildQuery("scores", SCORES, params as Record<string, unknown>));
  }

  /** `GET /v1/feed/injuries` (add-on): injury reports that aren't cleared. */
  injuries(params: InjuriesParams = {}): Promise<InjuriesBody> {
    return this.#get("/v1/feed/injuries", buildQuery("injuries", INJURIES, params as Record<string, unknown>));
  }

  /**
   * Exchange order books. With `league`: `GET /v1/feed/depth?league=`. With `eventId`: `GET /v1/feed/depth/{eventId}`
   * (a game that has started answers 409). Give one of the two, not both.
   */
  depth(params: DepthParams & { eventId: string }): Promise<DepthEventBody>;
  depth(params: DepthParams & { league: List }): Promise<DepthLeagueBody>;
  depth(params: DepthParams): Promise<DepthBody>;
  depth(params: DepthParams = {}): Promise<DepthBody> {
    const { league, eventId, ...rest } = params;
    const query = buildQuery("depth", DEPTH, rest as Record<string, unknown>, ["league", "eventId"]);
    const hasLeague = league !== undefined && league !== null;
    const hasEvent = eventId !== undefined && eventId !== null;
    if (hasLeague && hasEvent) {
      // The two routes are different answers (one game vs a league of games), so this doesn't choose between them for you.
      throw new TypeError("depth() takes league or eventId, not both.");
    }
    if (hasEvent) {
      required("depth", "an eventId", eventId);
      return this.#get(`/v1/feed/depth/${encodeURIComponent(eventId)}`, query);
    }
    required("depth", "a league or an eventId", league);
    return this.#get("/v1/feed/depth", `league=${encodeList("league", league)}${query ? `&${query}` : ""}`);
  }

  /** `GET /v1/feed/uptime`: each book's feed uptime, now and over the last hour, 24 hours and 7 days. */
  uptime(params: UptimeParams = {}): Promise<UptimeBody> {
    return this.#get("/v1/feed/uptime", buildQuery("uptime", UPTIME, params as Record<string, unknown>));
  }

  /**
   * Polls one league with `since`, keeping the `version` for you. Each answer is yielded untouched:
   * a whole league (`full: true`, or `version: null`) or only what changed (`full: false`).
   * Hand each one to a `Board` to keep a copy current, or apply it yourself in the docs' order.
   *
   * The docs: ask once with `since=0`, then send back the `version` you got. "When it's not available, you
   * get the full league with `"version": null`. Ask with `since=0` next time." And "always keep the newest one".
   * Keep the other params the same: a version belongs to the league list and the params it was asked with.
   */
  async *oddsChanges(league: List, params: OddsChangesParams = {}): AsyncGenerator<OddsAnswer, never, undefined> {
    const { interval = 1, since = 0, ...rest } = params;
    if (!(typeof interval === "number" && interval >= 0 && Number.isFinite(interval))) {
      throw new TypeError("interval is a number of seconds, 0 or more.");
    }
    // Checks the params before the first ask, so a typo fails at once rather than mid-loop.
    buildQuery("oddsChanges", ODDS, { ...rest, since }, ["league", "interval"]);
    let version: string | number = since;
    let lastAsk = 0;
    for (;;) {
      const wait = lastAsk + interval * 1000 - Date.now();
      if (lastAsk && wait > 0) await sleep(wait);
      lastAsk = Date.now();
      const answer = await this.odds(league, { ...rest, since: version });
      version = typeof answer.version === "string" ? answer.version : 0;
      yield answer;
    }
  }

  /**
   * Opens the WebSocket and subscribes, then yields every frame as the API sent it:
   * `for await (const frame of client.stream([{ league: "nba", markets: ["moneyline"] }])) { ... }`.
   * Up to 20 subscriptions per socket, and 3 sockets per key.
   */
  stream(subscriptions: Subscription | Subscription[]): FeedStream {
    const url = `${this.baseUrl.replace(/^http/, "ws")}/v1/feed/ws`;
    return new FeedStream({
      url,
      apiKey: this.#apiKey,
      subscriptions: Array.isArray(subscriptions) ? subscriptions : [subscriptions],
      timeoutMs: this.timeoutMs,
      userAgent: `oddsfloor-js/${VERSION}`,
    });
  }
}
