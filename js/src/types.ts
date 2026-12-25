// Descriptions of what the API sends, written from the public docs (https://oddsfloorapi.com/api-docs).
//
// They describe; they don't filter. Every method returns the API's own JSON untouched, and every type here
// has an index signature, so a field the API adds later reaches you without a new release of this library.

/** Any JSON object. */
export type Json = { [key: string]: unknown };

/** The fields every price carries, pregame and in-play. */
export interface PriceFields {
  /** A team (or fighter, or tennis player) name, `Over`, `Under` or `Draw`. */
  outcome: string;
  /** One standard name per player; on `team_total` the team as the book wrote it; otherwise `null`. */
  player: string | null;
  /** What the book printed for the player, byte for byte. `null` where `player` is `null`. */
  bookPlayer: string | null;
  /** `pl_...` holds across books, games and days; `pn_...` for one game only; `null` with no player. */
  playerId: string | null;
  /** The spread, total or prop number. `null` on a moneyline. */
  line: number | null;
  american: number;
  /** Not rounded. */
  decimal: number;
  /** The read that last changed this book's prices for this game. Not proof of a recent read. */
  readAt: string;
  /**
   * Only with `stamps`. When we last read this price's book, or `null`. The docs don't show its format:
   * they say it's "never later than `serverNow`" (epoch ms) and "never earlier than `readAt`" (ISO time).
   */
  checkedAt?: string | number | null;
  /** Only with `stamps`. When we first held this number. Same format note as `checkedAt`. */
  changedAt?: string | number | null;
  /** Only with `links` (always on the one-game route, for a key with bet links). */
  link?: string | null;
  [key: string]: unknown;
}

/** One price on the pregame odds routes. */
export interface Price extends PriceFields {
  /** `false` is the book's main line, `true` an alternate. */
  alt: boolean;
  /** Only with `names`. One id per player on one game. */
  playerKey?: string | null;
  /** One-game route only: the price we stored before this one for that exact line. */
  prevAmerican?: number | null;
  /** One-game route only: the oldest price we still hold for that exact line. */
  openAmerican?: number | null;
}

/** A game, as on `/v1/feed/events`. */
export interface Event {
  id: string;
  league: string;
  sport: string;
  start: string;
  home: string;
  away: string;
  /** `upcoming` or `started`. */
  status: string;
  /** Set when this game came from our last full copy (2 minutes old or less). */
  lastGood?: boolean;
  /** With `lastGood`: when that copy was made, epoch ms. */
  asOf?: number;
  [key: string]: unknown;
}

export interface BookPrices {
  book: string;
  prices: Price[];
  [key: string]: unknown;
}

export interface Market {
  market: string;
  books: BookPrices[];
  [key: string]: unknown;
}

/** A game with its markets, as on the odds routes. */
export interface OddsEvent extends Event {
  markets: Market[];
}

/** A price in a `since` changes answer or an `odds` channel `changes` frame: flat, with its game, market and book. */
export interface ChangedPrice extends Price {
  event: string;
  market: string;
  book: string;
}

/** A price in a `live` channel `changes` frame: flat, with its book's game. */
export interface LiveChangedPrice extends LivePrice {
  book: string;
  league: string;
  event: string;
  home: string;
  away: string;
  start: string;
}

/** A ladder in a `depth` channel `changes` frame: a whole ladder, with its game. */
export interface ChangedLadder extends Ladder {
  event: string;
}

/** A removed price: the same identity fields, without `american`, `decimal` and `readAt`. */
export interface RemovedPrice {
  event: string;
  market: string;
  book: string;
  outcome: string;
  player: string | null;
  bookPlayer: string | null;
  playerId: string | null;
  line: number | null;
  alt?: boolean;
  [key: string]: unknown;
}

/** Games that came or went, on a changes answer or an `odds` channel frame. */
export interface EventChanges {
  added: Event[];
  removed: string[];
  [key: string]: unknown;
}

/** `GET /v1/feed/odds?league=` without `since`, or a full `since` answer (`full: true`, or `version: null`). */
export interface OddsBody {
  serverNow: number;
  count: number;
  events: OddsEvent[];
  /** Games that couldn't be read at that moment, left out of `events`. Ask again. */
  unavailable?: unknown[];
  /** Only with `since`. `null` means "ask with `since=0` next time". */
  version?: string | null;
  full?: true;
  [key: string]: unknown;
}

/** A `since` answer that holds only what changed. */
export interface OddsChanges {
  serverNow: number;
  version: string;
  full: false;
  prices: ChangedPrice[];
  removed: RemovedPrice[];
  /** Only there when a game came or went. */
  events?: EventChanges;
  [key: string]: unknown;
}

export type OddsAnswer = OddsBody | OddsChanges;

/** `GET /v1/feed/odds/{eventId}`. */
export interface EventOddsBody {
  serverNow: number;
  event: OddsEvent;
  [key: string]: unknown;
}

/** `GET /v1/feed/history/{eventId}`, oldest first. */
export interface HistoryBody {
  serverNow: number;
  event: Event;
  count: number;
  prices: (Price & { book: string; market: string })[];
  [key: string]: unknown;
}

export interface Score {
  home: number;
  away: number;
  [key: string]: unknown;
}

/** One in-play price. In-play prices have no `alt`. */
export interface LivePrice extends PriceFields {
  market: string;
}

/** One book's in-play game. */
export interface LiveGame {
  book: string;
  league: string;
  event: string;
  /** The book's own team names: match across books on `event`, not on names. */
  home: string;
  away: string;
  /** The book's own start time. */
  start: string;
  /** When we last read this book's game, changed or not. */
  readAt: string;
  ageMs: number;
  /** Only where the book gives its running score. */
  score?: Score;
  prices: LivePrice[];
  [key: string]: unknown;
}

/** `GET /v1/feed/live`. */
export interface LiveBody {
  serverNow: number;
  count: number;
  games: LiveGame[];
  [key: string]: unknown;
}

export interface Me {
  serverNow: number;
  key: { id: string; name: string; last4: string; [key: string]: unknown };
  status: string;
  /** `null` for a key with no end date. */
  paidThrough: string | null;
  limits: { perMin: number; usedThisMinute: number; [key: string]: unknown };
  [key: string]: unknown;
}

export interface BooksBody {
  serverNow: number;
  books: { key: string; name: string; [key: string]: unknown }[];
  [key: string]: unknown;
}

export interface LeaguesBody {
  serverNow: number;
  leagues: { league: string; sport: string; upcoming: number; started: number; [key: string]: unknown }[];
  [key: string]: unknown;
}

export interface EventsBody {
  serverNow: number;
  count: number;
  events: Event[];
  [key: string]: unknown;
}

/** `GET /v1/feed/scores`. Its `serverNow` is an ISO time. */
export interface ScoresBody {
  serverNow: string;
  count: number;
  games: {
    eventId: string;
    league: string;
    home: string;
    away: string;
    start: string;
    /** `live`, `break` or `final`. */
    status: string;
    period: number;
    /** `quarter`, `half`, `period`, or `null`. */
    periodType: string | null;
    clock: string;
    score: Score;
    updatedAt: string;
    delayed: boolean;
    [key: string]: unknown;
  }[];
  [key: string]: unknown;
}

/** `GET /v1/feed/injuries`. Its `serverNow` is an ISO time. */
export interface InjuriesBody {
  serverNow: string;
  count: number;
  injuries: {
    league: string;
    team: string;
    player: string;
    playerId: string;
    status: string;
    statusText: string;
    injury: { type?: string; location?: string; detail?: string; side?: string; [key: string]: unknown };
    returnDate: string | null;
    updatedAt: string;
    seenAt: string;
    [key: string]: unknown;
  }[];
  [key: string]: unknown;
}

export interface Level {
  american: number;
  decimal: number;
  dollars: number;
  /** ProphetX leaves it out. Kalshi always says 1. */
  orders?: number;
  largest?: number;
  [key: string]: unknown;
}

/** One side of one line on one exchange, best price first. */
export interface Ladder {
  book: string;
  market: string;
  outcome: string;
  player: string | null;
  bookPlayer: string | null;
  playerId: string | null;
  line: number | null;
  /** Moves on every read, unlike `readAt` on prices. */
  readAt: string;
  totalDollars: number;
  levels: Level[];
  [key: string]: unknown;
}

export type Feeds = { [book: string]: { feedAt: string | null; ageMs: number | null; [key: string]: unknown } };

/** `GET /v1/feed/depth/{eventId}`. */
export interface DepthEventBody {
  serverNow: number;
  event: Event;
  feeds: Feeds;
  count: number;
  ladders: Ladder[];
  [key: string]: unknown;
}

/** `GET /v1/feed/depth?league=`. `count` is the number of games. */
export interface DepthLeagueBody {
  serverNow: number;
  feeds: Feeds;
  count: number;
  events: (Event & { ladders: Ladder[] })[];
  [key: string]: unknown;
}

export type DepthBody = DepthLeagueBody | DepthEventBody;

/** `GET /v1/feed/uptime`. */
export interface UptimeBody {
  serverNow: number;
  /** `null` when the numbers can't be read; then `books` is empty and `note` says so. */
  updatedAt: string | null;
  count: number;
  books: {
    book: string;
    name: string;
    /** `up`, `down` or `unknown`. */
    now: string;
    downSince?: string;
    uptime: { h1: number | null; h24: number | null; d7: number | null; [key: string]: unknown };
    hours: (number | null)[];
    [key: string]: unknown;
  }[];
  note?: string;
  [key: string]: unknown;
}

// ---- WebSocket frames ----

/** One subscribe, as the docs write it (the library adds `op: "subscribe"`). */
export interface Subscription {
  /** Only "subscribe", or left out: `stream()` sends subscribes only. */
  op?: "subscribe";
  /** Leave out for pregame odds. */
  channel?: "live" | "depth";
  /** One league or a comma list. An array is sent as the comma list. */
  league?: string | string[];
  leagues?: string[];
  markets?: string | string[];
  books?: string | string[];
  /** `odds` or `live` channel: adds `checkedAt` and `changedAt`. A subscription of its own. */
  stamps?: boolean;
  /** `odds` or `live` channel: adds `link`. A subscription of its own. */
  links?: boolean;
  /** With `links`: the US state, as its two-letter code. */
  state?: string;
  /** Fields the docs add after this release, merged into the subscribe op as given. */
  extra?: Record<string, unknown>;
}

export interface HelloFrame {
  type: "hello";
  serverNow: number;
  key: { id: string; name: string; last4: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface SubscribedFrame {
  type: "subscribed" | "unsubscribed";
  /** `<channel>|<leagues>|<markets>|<books>`, plus `|stamps` or `|links:<state>`. */
  sub: string;
  [key: string]: unknown;
}

export interface SnapshotFrame {
  type: "snapshot";
  sub: string;
  serverNow: number;
  /** The same body as the matching GET: odds, live or depth. Replace your copy. */
  data: OddsBody | LiveBody | DepthLeagueBody;
  [key: string]: unknown;
}

export interface ChangesFrame {
  type: "changes";
  sub: string;
  serverNow: number;
  /** Always there, empty when nothing of that kind moved. On depth each entry is a whole ladder. */
  prices: Json[];
  removed: Json[];
  /** `odds` channel, when games come or go. */
  events?: EventChanges;
  /** `live` channel: games whose score changed or that just appeared. `score` is `null` when the book gives none. */
  scores?: Json[];
  [key: string]: unknown;
}

export interface PongFrame {
  type: "pong";
  serverNow: number;
  [key: string]: unknown;
}

export interface ErrorFrame {
  type: "error";
  error: string;
  sub?: string;
  [key: string]: unknown;
}

export type Frame = HelloFrame | SubscribedFrame | SnapshotFrame | ChangesFrame | PongFrame | ErrorFrame;
