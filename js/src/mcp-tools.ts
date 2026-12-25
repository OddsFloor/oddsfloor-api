// The MCP server's tools: one per public route (two of them take a league or one game), plus get_best_prices, which reads
// the odds route and keeps the best price per side and line. Every call goes through the library's own Client, so the key,
// gzip, the refused redirect and the timeouts work the way they do for any other user of the library.
//
// What an assistant can hold is small next to what the feed sends: a whole league with props is tens of MB. So the tools
// default to the main game markets and each book's main line, leave a price's empty player fields out, and cut an answer
// that's still too big to fit, saying how much was left out and how to narrow the ask.

import type { Client } from "./client.js";
import { OddsFloorError } from "./errors.js";
import type { OddsEvent } from "./types.js";

export type JsonSchema = { [key: string]: unknown };
type Args = Record<string, unknown>;

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  /** returns the body to send back, and the arrays a cut walks down if it's too big */
  run(client: Client, args: Args): Promise<{ body: unknown; fit?: Fit }>;
}

/** how to cut a body that's too big: the arrays from the top down to the one whose entries are dropped */
export interface Fit {
  path: string[];
  unit: string;
  /** keep the last entries instead of the first (history is oldest first, and the newest matter most) */
  fromEnd?: boolean;
  hint: string;
}

const MAIN_MARKETS = ["moneyline", "spread", "total"];

const league = (required: boolean) => ({
  type: "string",
  description: `League slug from list_leagues, like nba, nfl, nhl, ncaab or ncaaf. A comma list asks for several.${required ? "" : " Leave it out for every league."}`,
});
const markets = (dflt: string) => ({
  type: "array",
  items: { type: "string" },
  description: `Market names, like moneyline, spread, total, team_total, or a prop such as points or passing_yards. ${dflt}`,
});
const books = {
  type: "array",
  items: { type: "string" },
  description: "Book keys from list_books. Leave it out for every book on your key.",
};
const eventId = { type: "string", description: "An event id (ev_...) from list_events or get_odds." };
const alternates = {
  type: "boolean",
  description: "Include alternate lines too. Default false: each book's main line only, which keeps the answer small.",
};
const links = { type: "boolean", description: "Add each price's bet link: the book's bet slip or page for that exact selection, or null." };
const state = { type: "string", description: "With links: the US state the links are for, as its two-letter code (pa, nj, ny). Default New Jersey." };

const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const list = (v: unknown): string[] | undefined => (v === undefined ? undefined : (v as string[]));
const listOr = (v: unknown, dflt: string[]) => list(v) ?? dflt;

/** keeps each book's main line only (alt: false), for the pregame odds shapes */
function mainLinesOnly(events: OddsEvent[]): void {
  for (const e of events) for (const m of e.markets ?? []) for (const b of m.books ?? []) b.prices = (b.prices ?? []).filter((p) => p.alt !== true);
}

/** the best price for each side and line of each game, across every book that quotes it */
export function bestPrices(events: OddsEvent[], opts: { alternates: boolean }) {
  return events.map((e) => {
    type Row = { market: string; outcome: string; player?: string; line?: number; american: number; decimal: number; books: string[]; quotes: number };
    const rows = new Map<string, Row>();
    const keyOf = (market: string, p: { outcome: string; player: string | null; playerId: string | null; line: number | null }) =>
      // a player is joined on playerId (one id per player across books) where there is one, else on the standard name
      JSON.stringify([market, p.outcome, p.playerId ?? p.player ?? null, p.line ?? null]);
    // Without alternates: the lines some book posts as its main line. Every book's price at that exact line counts, main
    // or alternate at that book, so the best price there is the best anyone has up at it.
    const mainKeys = new Set<string>();
    if (!opts.alternates) {
      for (const m of e.markets ?? []) for (const b of m.books ?? []) for (const p of b.prices ?? []) if (p.alt !== true) mainKeys.add(keyOf(m.market, p));
    }
    for (const m of e.markets ?? []) {
      for (const b of m.books ?? []) {
        for (const p of b.prices ?? []) {
          const key = keyOf(m.market, p);
          if (!opts.alternates && !mainKeys.has(key)) continue;
          let row = rows.get(key);
          if (!row) {
            row = { market: m.market, outcome: p.outcome, american: p.american, decimal: p.decimal, books: [], quotes: 0 };
            if (p.player != null) row.player = p.player;
            if (p.line != null) row.line = p.line;
            rows.set(key, row);
          }
          row.quotes++;
          // Compare on decimal, which isn't rounded. Novig's `top` (a better price with under $10 behind it) isn't used:
          // the docs say the price itself is the number to compare books with.
          if (p.decimal > row.decimal) {
            row.american = p.american;
            row.decimal = p.decimal;
            row.books = [b.book];
          } else if (p.decimal === row.decimal && !row.books.includes(b.book)) {
            row.books.push(b.book);
          }
        }
      }
    }
    for (const row of rows.values()) row.books.sort();
    const out: Record<string, unknown> = { id: e.id, league: e.league, start: e.start, home: e.home, away: e.away, status: e.status };
    if (e.lastGood) out.lastGood = true;
    out.lines = [...rows.values()];
    return out;
  });
}

const PRICE_ARRAYS = new Set(["prices", "ladders"]);

/** Leaves a price's empty player fields and line out (null on a game line), and bookPlayer where it's the same as
 * player. Only inside prices and ladders: a null elsewhere can mean something (paidThrough null: no end date). */
export function compact(value: unknown, inPrices = false): unknown {
  if (Array.isArray(value)) return value.map((v) => compact(v, inPrices));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  const src = value as Record<string, unknown>;
  for (const [k, v] of Object.entries(src)) {
    if (inPrices) {
      if ((k === "player" || k === "bookPlayer" || k === "playerId" || k === "line") && v === null) continue;
      if (k === "bookPlayer" && v === src.player) continue;
    }
    out[k] = compact(v, inPrices || PRICE_ARRAYS.has(k));
  }
  return out;
}

function countLeaves(node: unknown, path: string[]): number {
  const arr = (node as Record<string, unknown> | null)?.[path[0]!];
  if (!Array.isArray(arr)) return 0;
  return path.length === 1 ? arr.length : arr.reduce((n: number, child) => n + countLeaves(child, path.slice(1)), 0);
}

/** a copy holding the first k leaves (or the last k), dropping a parent left with none */
function keepLeaves(node: unknown, path: string[], k: number, fromEnd: boolean): { node: unknown; kept: number } {
  const src = node as Record<string, unknown>;
  const arr = src[path[0]!] as unknown[] | undefined;
  if (!Array.isArray(arr)) return { node, kept: 0 };
  if (path.length === 1) {
    const take = Math.min(k, arr.length);
    return { node: { ...src, [path[0]!]: fromEnd ? arr.slice(arr.length - take) : arr.slice(0, take) }, kept: take };
  }
  const children: unknown[] = [];
  let left = k;
  const order = fromEnd ? [...arr].reverse() : arr;
  for (const child of order) {
    if (left <= 0) break;
    const r = keepLeaves(child, path.slice(1), left, fromEnd);
    if (r.kept > 0) children.push(r.node);
    left -= r.kept;
  }
  if (fromEnd) children.reverse();
  return { node: { ...src, [path[0]!]: children }, kept: k - left };
}

/** the body as JSON text, at most `max` characters: cut down `fit.path` when it's bigger, with a note on what's gone */
export function render(body: unknown, fit: Fit | undefined, max: number): string {
  const whole = JSON.stringify(body);
  if (whole.length <= max || !fit) return whole.length <= max ? whole : cutText(whole, max);
  const total = countLeaves(body, fit.path);
  const withNote = (k: number) => {
    const { node } = keepLeaves(body, fit.path, k, !!fit.fromEnd);
    const note = { kept: k, of: total, unit: fit.unit, note: `Cut to fit: ${k} of ${total} ${fit.unit}${fit.fromEnd ? ", the newest" : ""}.${fit.hint ? ` ${fit.hint}` : ""}` };
    return JSON.stringify({ ...(node as object), truncated: note });
  };
  let lo = 0, hi = total, best = withNote(0);
  if (best.length > max) return cutText(whole, max);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const text = withNote(mid);
    if (text.length <= max) { lo = mid; best = text; } else hi = mid - 1;
  }
  return best;
}

/** the last resort for a body with no list to cut: valid JSON that says so */
function cutText(whole: string, max: number): string {
  return JSON.stringify({ truncated: { note: `The answer was ${whole.length} characters, over the ${max} this server sends. Narrow the ask.` } });
}

/** the message an assistant reads when a call fails: what happened, in the API's own words where it gave some, and what to do */
export function describeError(error: unknown): string {
  if (error instanceof OddsFloorError) {
    // the API's own sentence, without a closing period: the text below goes on after it
    const said = error.message.replace(/[.\s]+$/, "");
    switch (error.status) {
      case 401:
        return `The API refused the key (401): ${said}. Check ODDSFLOOR_API_KEY. Keys, and a free 3-day trial key, are at https://oddsfloorapi.com/`;
      case 403:
        return `That part of the feed isn't on this key (403): ${said}`;
      case 404:
        return `Not found (404): ${said}. Event ids come from list_events.`;
      case 409:
        return `That game has started (409): ${said}. Its in-play prices are on get_live_odds.`;
      case 429:
        return `Over this key's requests a minute (429). Try again in ${error.retryAfter ?? 60} seconds.`;
      case 400:
        return `The API refused the request (400): ${said}`;
      case 503:
        return `The feed couldn't be read this moment (503): ${said}. Try again.`;
      case undefined:
        return `Couldn't get an answer from the API: ${said}`;
      default:
        return `The API answered ${error.status}: ${said}`;
    }
  }
  if (error instanceof TypeError) return `Bad arguments: ${error.message}`;
  return `Something went wrong: ${error instanceof Error ? error.message : String(error)}`;
}

const NARROW = "Narrow it with markets, books, or one game (event_id).";

export const TOOLS: ToolDef[] = [
  {
    name: "get_key_info",
    title: "Your API key",
    description: "Your API key's name, last four characters, rate limit (requests a minute, and how many you've used this minute) and the date it's good through (null: no end date). Call it to check the key works.",
    inputSchema: object({}),
    run: async (c) => ({ body: await c.me() }),
  },
  {
    name: "list_books",
    title: "Books",
    description: "Every book the feed has served prices from in the last 7 days: its key (use it in the books filter of the other tools) and its display name. A book that's down right now stays on the list; get_book_uptime shows it down.",
    inputSchema: object({}),
    run: async (c) => ({ body: await c.books(), fit: { path: ["books"], unit: "books", hint: "" } }),
  },
  {
    name: "list_leagues",
    title: "Leagues",
    description: "Leagues on the board right now, with their sport, how many games haven't started (upcoming) and how many started in the last 6 hours (started). Use the league slugs in the other tools.",
    inputSchema: object({}),
    run: async (c) => ({ body: await c.leagues(), fit: { path: ["leagues"], unit: "leagues", hint: "" } }),
  },
  {
    name: "list_events",
    title: "Games",
    description: "Games: id, league, start time (UTC), home and away teams, and status. Holds every upcoming game and every game that started in the last 6 hours. Use an id with get_event_odds, get_line_history or get_exchange_depth.",
    inputSchema: object({
      league: league(false),
      status: { type: "string", enum: ["upcoming", "started", "all"], description: "upcoming, started (in the last 6 hours) or all. Default all." },
    }),
    run: async (c, a) => ({
      body: await c.events({ league: a.league as string | undefined, status: a.status as string | undefined }),
      fit: { path: ["events"], unit: "games", hint: "Narrow it with league or status." },
    }),
  },
  {
    name: "get_odds",
    title: "Odds for a league",
    description: "Current pregame prices for every upcoming game in a league, by market and book, in American and decimal odds. A game drops off when it starts (use get_live_odds then). Defaults to moneyline, spread and total and each book's main line; ask for props or alternates by name. For the best price per side across books, get_best_prices is smaller.",
    inputSchema: object({
      league: league(true),
      markets: markets("Default moneyline, spread and total."),
      books,
      alternates,
      links,
      state,
    }, ["league"]),
    run: async (c, a) => {
      const body = await c.odds(a.league as string, {
        markets: listOr(a.markets, MAIN_MARKETS),
        books: list(a.books),
        links: a.links === true || undefined,
        state: a.state as string | undefined,
      });
      if (a.alternates !== true) mainLinesOnly(body.events);
      return { body, fit: { path: ["events", "markets", "books", "prices"], unit: "prices", hint: NARROW } };
    },
  },
  {
    name: "get_event_odds",
    title: "Odds for one game",
    description: "One upcoming game, every market it carries (or the ones you name), by book, with each price's previous and opening price and its bet link where the key has links. A game that has started answers with an error: use get_live_odds.",
    inputSchema: object({
      event_id: eventId,
      markets: markets("Default every market the game carries."),
      books,
      alternates,
      state,
    }, ["event_id"]),
    run: async (c, a) => {
      const body = await c.eventOdds(a.event_id as string, { markets: list(a.markets), books: list(a.books), state: a.state as string | undefined });
      if (a.alternates !== true && body.event) mainLinesOnly([body.event]);
      return { body, fit: { path: ["event", "markets", "books", "prices"], unit: "prices", hint: "Narrow it with markets or books." } };
    },
  },
  {
    name: "get_best_prices",
    title: "Best price per side",
    description: "The best pregame price for each side and line of every game in a league (or one game), across every book on your key: the price, the books that have it, and how many books quote that side. Read from the same prices as get_odds. Defaults to moneyline, spread and total, and to the lines some book posts as its main line.",
    inputSchema: object({
      league: league(false),
      event_id: { type: "string", description: "One game's id instead of a league." },
      markets: markets("Default moneyline, spread and total."),
      books,
      alternates: { type: "boolean", description: "Include every alternate line too. Default false: only lines some book posts as its main line." },
    }),
    run: async (c, a) => {
      const hasLeague = a.league !== undefined, hasEvent = a.event_id !== undefined;
      if (hasLeague === hasEvent) throw new TypeError("get_best_prices takes league or event_id, one of the two.");
      const opts = { markets: listOr(a.markets, MAIN_MARKETS), books: list(a.books) };
      let serverNow: unknown, events: OddsEvent[], unavailable: unknown;
      if (hasEvent) {
        const body = await c.eventOdds(a.event_id as string, opts);
        serverNow = body.serverNow;
        events = body.event ? [body.event] : [];
      } else {
        const body = await c.odds(a.league as string, opts);
        serverNow = body.serverNow;
        events = body.events;
        unavailable = body.unavailable;
      }
      const out: Record<string, unknown> = { serverNow, count: events.length, events: bestPrices(events, { alternates: a.alternates === true }) };
      if (Array.isArray(unavailable) && unavailable.length) out.unavailable = unavailable;
      return { body: out, fit: { path: ["events", "lines"], unit: "lines", hint: NARROW } };
    },
  },
  {
    name: "get_live_odds",
    title: "In-play odds",
    description: "In-play prices: one entry per book per game, with the game's event id, how old the read is (ageMs) and the running score where the book gives one. Team names are our game's names, the same on every book. In-play prices don't mark alternate lines.",
    inputSchema: object({
      league: { type: "string", description: "One league slug from list_leagues. Leave it out for every league." },
      event_id: { type: "string", description: "Keep only this game (filtered here, after the call)." },
      markets: markets("Leave it out for every market."),
      books,
      links: { type: "boolean", description: "Add the bet link read with each live price, or null." },
      state,
    }),
    run: async (c, a) => {
      const body = await c.live({
        league: a.league as string | undefined,
        markets: list(a.markets),
        books: list(a.books),
        links: a.links === true || undefined,
        state: a.state as string | undefined,
        // our game's names on every book (the docs' `teams=1`), sent through extra: this release's live() predates it
        extra: { teams: 1 },
      });
      if (a.event_id !== undefined) {
        body.games = body.games.filter((g) => g.event === a.event_id);
        body.count = body.games.length;
      }
      return { body, fit: { path: ["games", "prices"], unit: "prices", hint: "Narrow it with league, event_id, markets or books." } };
    },
  },
  {
    name: "get_line_history",
    title: "Line history for one game",
    description: "The prices stored for one game, oldest first: every move of every line we kept (the newest 80 per line). A game that has started answers with an empty list.",
    inputSchema: object({
      event_id: eventId,
      markets: markets("Leave it out for every market."),
      books,
      limit: { type: "integer", minimum: 1, maximum: 50000, description: "Keep the newest N prices. Default 200 here (the API's own default is 5000)." },
    }, ["event_id"]),
    run: async (c, a) => ({
      body: await c.history(a.event_id as string, { markets: list(a.markets), books: list(a.books), limit: (a.limit as number | undefined) ?? 200 }),
      fit: { path: ["prices"], unit: "prices", fromEnd: true, hint: "Narrow it with markets, books or limit." },
    }),
  },
  {
    name: "get_exchange_depth",
    title: "Exchange order books",
    description: "Exchange order books for a league's upcoming games, or one game: for each side of each line, every price level you can bet at, best first, with the dollars resting there. Defaults to moneyline, spread and total.",
    inputSchema: object({
      league: { type: "string", description: "One league slug from list_leagues." },
      event_id: { type: "string", description: "One game's id instead of a league." },
      markets: markets("Default moneyline, spread and total."),
      books: { type: "array", items: { type: "string" }, description: "Exchange keys as list_books gives them. Leave it out for every exchange." },
    }),
    run: async (c, a) => {
      const hasLeague = a.league !== undefined, hasEvent = a.event_id !== undefined;
      if (hasLeague === hasEvent) throw new TypeError("get_exchange_depth takes league or event_id, one of the two.");
      const opts = { markets: listOr(a.markets, MAIN_MARKETS), books: list(a.books) };
      if (hasEvent) {
        return { body: await c.depth({ eventId: a.event_id as string, ...opts }), fit: { path: ["ladders"], unit: "ladders", hint: "Narrow it with markets or books." } };
      }
      return { body: await c.depth({ league: a.league as string, ...opts }), fit: { path: ["events", "ladders"], unit: "ladders", hint: NARROW } };
    },
  },
  {
    name: "get_book_uptime",
    title: "Book uptime",
    description: "How reliably each book's prices have reached the feed: up, down or unknown right now (and since when it's been down), percent up over the last hour, 24 hours and 7 days, and each of the last 24 hours.",
    inputSchema: object({ books: { type: "array", items: { type: "string" }, description: "Book keys from list_books. Leave it out for every book checked." } }),
    run: async (c, a) => ({ body: await c.uptime({ books: list(a.books) }), fit: { path: ["books"], unit: "books", hint: "Narrow it with books." } }),
  },
  {
    name: "get_scores",
    title: "Live scores",
    description: "Score and clock of every game in progress the feed can place, under the same event ids as the odds: status (live, break or final), period, clock and score. An add-on: a key without it gets an error saying so.",
    inputSchema: object({
      league: league(false),
      event_ids: { type: "array", items: { type: "string" }, description: "Keep only these games." },
    }),
    run: async (c, a) => ({
      body: await c.scores({ league: a.league as string | undefined, eventId: list(a.event_ids) }),
      fit: { path: ["games"], unit: "games", hint: "Narrow it with league or event_ids." },
    }),
  },
  {
    name: "get_injuries",
    title: "Injury reports",
    description: "Every injury report that isn't cleared, for the NBA, NFL, NHL, MLB and WNBA: player, playerId (the same id the odds' player props carry), status, the injury and the expected return date. An add-on: a key without it gets an error saying so.",
    inputSchema: object({
      league: league(false),
      team: { type: "string", description: "One team, by its full name (Atlanta Hawks)." },
    }),
    run: async (c, a) => ({
      body: await c.injuries({ league: a.league as string | undefined, team: a.team as string | undefined }),
      fit: { path: ["injuries"], unit: "reports", hint: "Narrow it with league or team." },
    }),
  },
];

/** The arguments checked against a tool's own schema, the subset these schemas use. A comma string is taken for a list. */
export function checkArgs(tool: ToolDef, raw: unknown): Args {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new TypeError(`${tool.name} takes an object of arguments.`);
  const schema = tool.inputSchema as { properties: Record<string, JsonSchema>; required?: string[] };
  const out: Args = {};
  for (const [name, value] of Object.entries(raw as Args)) {
    const prop = schema.properties[name];
    if (!prop) {
      const names = Object.keys(schema.properties);
      throw new TypeError(`${tool.name} doesn't take "${name}". ${names.length ? `It takes: ${names.join(", ")}.` : "It takes no arguments."}`);
    }
    if (value === undefined || value === null) continue;
    out[name] = checkValue(`${tool.name}: ${name}`, prop, value);
  }
  for (const name of schema.required ?? []) if (out[name] === undefined) throw new TypeError(`${tool.name} needs ${name}.`);
  return out;
}

function checkValue(what: string, prop: JsonSchema, value: unknown): unknown {
  switch (prop.type) {
    case "string": {
      if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${what} is a string, not empty.`);
      const v = value.trim();
      if (Array.isArray(prop.enum) && !prop.enum.includes(v)) throw new TypeError(`${what} is one of ${prop.enum.join(", ")}.`);
      return v;
    }
    case "boolean":
      if (typeof value !== "boolean") throw new TypeError(`${what} is true or false.`);
      return value;
    case "integer": {
      const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
      if (typeof n !== "number" || !Number.isInteger(n)) throw new TypeError(`${what} is a whole number.`);
      if (typeof prop.minimum === "number" && n < prop.minimum) throw new TypeError(`${what} is ${prop.minimum} or more.`);
      if (typeof prop.maximum === "number" && n > prop.maximum) throw new TypeError(`${what} is ${prop.maximum} or less.`);
      return n;
    }
    case "array": {
      const items = typeof value === "string" ? value.split(",") : value;
      if (!Array.isArray(items) || items.some((x) => typeof x !== "string")) throw new TypeError(`${what} is a list of strings.`);
      const clean = items.map((x: string) => x.trim()).filter((x: string) => x !== "");
      if (!clean.length) throw new TypeError(`${what} is empty. Leave it out for every one.`);
      return clean;
    }
    default:
      return value;
  }
}
