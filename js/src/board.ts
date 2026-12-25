// A local copy of one subscription, kept current from its frames.
//
// Everything here follows the "WebSocket" and "Only what changed: `since`" sections of the public docs
// (https://oddsfloorapi.com/api-docs). Where the docs leave something unsaid, the comment says so and says
// what this file does about it.
//
// This file has no runtime imports on purpose: test/proof.check.mjs copies the built board.js alone, breaks
// its apply order, and checks that the Board tests fail.

import type { Json } from "./types.js";

type Channel = "odds" | "live" | "depth";

/** One game, as `games()` yields it: the game's own fields, plus `prices`, its current prices. */
export type BoardGame<P extends Json = Json> = Json & { prices: P[] };

const CHANNELS: readonly string[] = ["odds", "live", "depth"];

function entries(value: unknown): Json[] {
  return Array.isArray(value) ? (value as Json[]) : [];
}

// A field that isn't there and a field that's null are the same in a key: a removed entry and the price it
// removes must land on the same key whichever way the API writes an empty field.
function keyOf(values: unknown[]): string {
  return JSON.stringify(values.map((value) => (value === undefined ? null : value)));
}

function without(object: Json, field: string): Json {
  const copy: Json = { ...object };
  delete copy[field];
  return copy;
}

// The docs: "To keep your own copy, key each price on `event`, `market`, `book`, `outcome`, `player`,
// `bookPlayer`, `line` and `alt` (live: the entry's `book`, `league`, `home`, `away`, `start`, then `market`,
// `outcome`, `player`, `bookPlayer`, `line`)." The REST `since` section names the same identity ("`bookPlayer`
// where it differs from `player`", which keys the same prices apart).
//
// The key is split in two: the game part, then the price within the game. On odds and depth a game is its
// `event` id. On live it's one book's game: `book`, `league`, `home`, `away`, `start`, exactly as the docs
// key it (not `event`).
//
// Depth: the docs don't name a key for ladders. Ladders carry the same fields as prices minus `alt`, so they're
// keyed like odds prices, with `alt` absent (null) on both sides.
//
// `bookPlayer` in the key: the `since` section has it only "where it differs from `player`". So a `bookPlayer`
// that isn't there (or is null) counts as equal to `player`: `{ player: "Tyrese Maxey" }` and
// `{ player: "Tyrese Maxey", bookPlayer: "Tyrese Maxey" }` are one line, in a lookup and in a removal, while a
// book's second spelling (`bookPlayer: "T. Maxey"`) is still a price of its own.
function gameKey(channel: Channel, entry: Json): string {
  if (channel === "live") return keyOf([entry.book, entry.league, entry.home, entry.away, entry.start]);
  return keyOf([entry.event]);
}

function priceKey(channel: Channel, entry: Json): string {
  const bookPlayer = entry.bookPlayer ?? entry.player;
  if (channel === "live") return keyOf([entry.market, entry.outcome, entry.player, bookPlayer, entry.line]);
  return keyOf([entry.market, entry.book, entry.outcome, entry.player, bookPlayer, entry.line, entry.alt]);
}

// The game fields a live price or score entry carries, so a game first seen in a `changes` frame gets a header.
function liveGameFields(entry: Json): Json {
  return {
    book: entry.book,
    league: entry.league,
    event: entry.event,
    home: entry.home,
    away: entry.away,
    start: entry.start,
  };
}

/**
 * Keeps a local copy of one subscription current. Feed it every frame with `apply(frame)`; it ignores the
 * frames that aren't for it. Works on all three channels (`odds`, `live`, `depth`), and on the REST odds
 * answers `client.oddsChanges()` yields.
 *
 * The prices it holds are the API's own objects. On a snapshot they're nested under their game, market and
 * book, so the Board adds those (`event`, `market`, `book`, and on live the game's `league`, `home`, `away`,
 * `start`) to give every price the flat shape a `changes` frame uses.
 *
 * In TypeScript, name that shape to get typed prices back: `new Board<ChangedPrice>()` for odds,
 * `new Board<LiveChangedPrice>(sub)` for live, `new Board<ChangedLadder>(sub)` for depth.
 */
export class Board<P extends Json = Json> {
  /** The `sub` this board follows. Without one given, the first snapshot's. `null` on a REST board. */
  sub: string | null;
  /** `odds`, `live` or `depth`, read off the `sub` (`<channel>|<leagues>|<markets>|<books>`). */
  channel: Channel | null = null;
  /** `serverNow` of the last frame or answer applied. */
  serverNow: unknown = null;
  /** True once a snapshot (or a whole REST answer) has been applied. */
  ready = false;

  readonly #games = new Map<string, Json>();
  readonly #prices = new Map<string, Map<string, Json>>();
  // A REST board takes REST answers only, and a socket board socket frames only: mixing the two would apply
  // changes to a copy they weren't made against.
  #rest = false;

  constructor(sub?: string) {
    this.sub = sub ?? null;
    if (this.sub !== null) this.channel = channelOf(this.sub);
  }

  /** Applies one frame (or one REST odds answer). Returns true when it changed the copy, false when it was ignored. */
  apply(frame: unknown): boolean {
    if (!frame || typeof frame !== "object") return false;
    const f = frame as Json;
    if (f.type === undefined) return this.#applyAnswer(f);
    if (f.type !== "snapshot" && f.type !== "changes") return false;
    if (this.#rest) throw new TypeError("This Board follows REST answers; give socket frames to another Board.");
    if (this.sub === null) {
      // No sub given: follow the first snapshot's. A `changes` frame can't come first: "The first frame for a
      // subscription is the full answer".
      if (f.type !== "snapshot" || typeof f.sub !== "string") return false;
      this.sub = f.sub;
      this.channel = channelOf(f.sub);
    } else if (f.sub !== this.sub) {
      return false;
    }
    if (f.type === "snapshot") {
      // "If another ever comes for the same `sub`, replace your copy with it." The same goes for the fresh
      // snapshot sent when the shape of the prices changes, and the one after a reconnect.
      this.#replace((f.data ?? {}) as Json);
    } else {
      if (!this.ready) return false;
      this.#change(f);
    }
    this.serverNow = f.serverNow ?? null;
    return true;
  }

  // A REST answer from `GET /v1/feed/odds?league=`. The docs: a changes answer is `"full": false`; anything
  // else is the whole league (`full: true`, `"version": null`, or a plain ask without `since`): "Replace your
  // copy with it."
  #applyAnswer(answer: Json): boolean {
    if (this.sub !== null) throw new TypeError("This Board follows a socket sub; give REST answers to another Board.");
    this.#rest = true;
    this.channel = "odds";
    if (answer.full === false) {
      if (!this.ready) return false;
      this.#change(answer);
    } else if (Array.isArray(answer.events)) {
      this.#replace(answer);
    } else {
      throw new TypeError("Not a frame or an odds answer: Board.apply() takes socket frames or odds() answers.");
    }
    this.serverNow = answer.serverNow ?? null;
    return true;
  }

  /**
   * The current price of one line, looked up by its whole key. A field you leave out counts as `null`, except
   * `bookPlayer`, which counts as equal to `player`.
   */
  price(line: Json): P | undefined {
    const channel = this.channel;
    if (channel === null) return undefined;
    return this.#prices.get(gameKey(channel, line))?.get(priceKey(channel, line)) as P | undefined;
  }

  /**
   * Every current price whose fields match `filter` (`{ event, market: "points", player: "Tyrese Maxey" }`).
   * A field you leave out matches anything; `null` matches a field that's `null` or not there.
   */
  find(filter: Json = {}): P[] {
    const channel = this.channel;
    if (channel === null) return [];
    const fields = Object.keys(filter).filter((field) => filter[field] !== undefined);
    const matches = (price: Json) => fields.every((field) => (price[field] ?? null) === filter[field]);
    // With the whole game part of the key in the filter, only that game is searched.
    const gameFields = channel === "live" ? ["book", "league", "home", "away", "start"] : ["event"];
    const games = gameFields.every((field) => filter[field] !== undefined)
      ? [this.#prices.get(gameKey(channel, filter))].filter((game) => game !== undefined)
      : [...this.#prices.values()];
    const out: P[] = [];
    for (const game of games) for (const price of game.values()) if (matches(price)) out.push(price as P);
    return out;
  }

  /** Each game held, with its current prices. On depth each "price" is a whole ladder, as in the frames. */
  *games(): IterableIterator<BoardGame<P>> {
    for (const [key, header] of this.#games) {
      yield { ...header, prices: [...(this.#prices.get(key)?.values() ?? [])] as P[] };
    }
  }

  /** How many prices (on depth, ladders) the board holds. */
  get size(): number {
    let count = 0;
    for (const game of this.#prices.values()) count += game.size;
    return count;
  }

  // ---- snapshot: replace the copy ----

  #replace(data: Json): void {
    this.#games.clear();
    this.#prices.clear();
    const channel = this.channel as Channel;
    if (channel === "live") {
      // The body of `GET /v1/feed/live`: `games`, one entry per book per game, each with its `prices`.
      for (const game of entries(data.games)) {
        this.#games.set(gameKey("live", game), without(game, "prices"));
        for (const price of entries(game.prices)) this.#put({ ...liveGameFields(game), ...price });
      }
    } else {
      // Odds: the body of `GET /v1/feed/odds?league=`, `events[].markets[].books[].prices[]`.
      // Depth: the body of `GET /v1/feed/depth?league=`, `events[].ladders[]`.
      const nested = channel === "odds" ? "markets" : "ladders";
      for (const event of entries(data.events)) {
        this.#games.set(gameKey(channel, { event: event.id }), without(event, nested));
        if (channel === "odds") {
          for (const market of entries(event.markets)) {
            for (const book of entries(market.books)) {
              for (const price of entries(book.prices)) {
                this.#put({ event: event.id, market: market.market, book: book.book, ...price });
              }
            }
          }
        } else {
          for (const ladder of entries(event.ladders)) this.#put({ event: event.id, ...ladder });
        }
      }
    }
    this.ready = true;
  }

  // ---- changes: the docs' order ----
  //
  // From the `since` section, which says it's the same on the WebSocket:
  //   1. `events.removed`: drop those games and every price they had.
  //   2. `removed`: drop each of those prices.
  //   3. `prices`: add each one, or replace the one you hold with the same identity.
  //   4. `events.added`: add those games ... "Replace the game, keep its prices."
  // And from the WebSocket section: "Apply `removed` before `prices` in every `changes` frame."
  //
  // The order matters when one frame names a key in both places: a game that "left and came back", or that we
  // "send whole again (one of our servers restarted, or the game moved between them)". Dropping last would
  // delete what was just sent.
  //
  // `events` is only on the odds channel and `scores` only on live ("Also" in the docs' table), so each is
  // applied only there. The docs give no place in the order for `scores`; it touches only the game's own
  // fields, never a price, so it goes last.
  #change(frame: Json): void {
    const channel = this.channel as Channel;
    const events = (channel === "odds" ? frame.events : undefined) as Json | undefined;
    for (const id of entries(events?.removed)) this.#dropGame(gameKey(channel, { event: id }));
    for (const entry of entries(frame.removed)) this.#drop(entry);
    for (const entry of entries(frame.prices)) this.#put(entry);
    for (const event of entries(events?.added)) {
      this.#games.set(gameKey(channel, { event: event.id }), without(event, "markets"));
    }
    if (channel === "live") {
      for (const score of entries(frame.scores)) {
        // `[ { book, league, event, home, away, start, score } ]` "for games whose score changed or that just
        // appeared". The entry's fields go onto the game; the rest of the game (`readAt`, `ageMs`) stays.
        const key = gameKey("live", score);
        this.#games.set(key, { ...(this.#games.get(key) ?? {}), ...score });
      }
    }
  }

  #put(entry: Json): void {
    const channel = this.channel as Channel;
    const key = gameKey(channel, entry);
    if (!this.#games.has(key)) {
      // A price for a game we don't hold yet. On odds its game comes in `events.added` in the same frame (step 4
      // replaces this). Depth frames have no `events`, so a new game there is known only by its id. A live price
      // carries its game's fields.
      this.#games.set(key, channel === "live" ? liveGameFields(entry) : { id: entry.event });
    }
    let game = this.#prices.get(key);
    if (!game) {
      game = new Map();
      this.#prices.set(key, game);
    }
    game.set(priceKey(channel, entry), entry);
  }

  // A removal we don't hold is fine: "A merged frame can name a price in `removed` that you never saw ...
  // ignore it."
  //
  // Live and depth: the docs don't say when a game leaves those channels (there's no `events` there), so a game
  // whose prices are all removed stays, with an empty `prices`, until the next snapshot. Nothing is guessed away.
  #drop(entry: Json): void {
    const channel = this.channel as Channel;
    this.#prices.get(gameKey(channel, entry))?.delete(priceKey(channel, entry));
  }

  #dropGame(key: string): void {
    this.#games.delete(key);
    this.#prices.delete(key);
  }
}

function channelOf(sub: string): Channel {
  const channel = sub.split("|")[0] ?? "";
  if (!CHANNELS.includes(channel)) {
    throw new TypeError(`Board doesn't know the "${channel}" channel (sub "${sub}"). It knows odds, live and depth.`);
  }
  return channel as Channel;
}
