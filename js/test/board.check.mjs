// Board tests, built from the public docs' own example bodies (https://oddsfloorapi.com/api-docs).
//
// BOARD_UNDER_TEST points these tests at another copy of board.js. test/proof.check.mjs uses it to run them
// against a copy with a broken apply order and check that they fail.

import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const target = process.env.BOARD_UNDER_TEST ?? fileURLToPath(new URL("../dist/board.js", import.meta.url));
const { Board } = await import(pathToFileURL(target).href);

const clone = (value) => structuredClone(value);
const EVENT = "ev_rJFfJLTKdTwq61rm";

// The docs' `GET /v1/feed/odds?league=` example, word for word, except one thing: the docs elide the spread
// market as `"books": [ "..." ]`. It's filled in here with FanDuel's two alternate spread prices, built from
// the docs' own `removed` example (FanDuel, spread, Memphis Grizzlies, 6.5, alt), so the removal below has a
// price to remove. The prices on those two (-110, -110) are ours.
const ODDS_BODY = {
  serverNow: 1796101800000,
  count: 1,
  events: [
    {
      id: EVENT, league: "nba", sport: "basketball", start: "2026-12-02T00:10:00.000Z",
      home: "Philadelphia 76ers", away: "Memphis Grizzlies", status: "upcoming",
      markets: [
        { market: "moneyline", books: [
          { book: "draftkings", prices: [
            { outcome: "Philadelphia 76ers", player: null, bookPlayer: null, playerId: null, line: null, alt: false, american: -225, decimal: 1.444, readAt: "2026-12-01T04:33:52.713Z" },
            { outcome: "Memphis Grizzlies", player: null, bookPlayer: null, playerId: null, line: null, alt: false, american: 175, decimal: 2.75, readAt: "2026-12-01T04:33:52.713Z" } ] } ] },
        { market: "spread", books: [
          { book: "fanduel", prices: [
            { outcome: "Memphis Grizzlies", player: null, bookPlayer: null, playerId: null, line: 6.5, alt: true, american: -110, decimal: 1.909, readAt: "2026-12-01T04:33:52.713Z" },
            { outcome: "Philadelphia 76ers", player: null, bookPlayer: null, playerId: null, line: -6.5, alt: true, american: -110, decimal: 1.909, readAt: "2026-12-01T04:33:52.713Z" } ] } ] },
        { market: "points", books: [
          { book: "fanduel", prices: [
            { outcome: "Over", player: "Tyrese Maxey", bookPlayer: "Tyrese Maxey", playerId: "pl_Qm4vT8rLx2Ka", line: 27.5, alt: false, american: -114, decimal: 1.877, readAt: "2026-12-01T05:01:12.408Z" } ] } ] },
      ],
    },
  ],
};

// The docs' changes example ("A changes answer"), word for word, as the body of an `odds` channel frame: one
// moved price, one removal, a game added and a game removed.
const CHANGES = {
  serverNow: 1796101801000,
  prices: [ { event: EVENT, market: "moneyline", book: "draftkings", outcome: "Philadelphia 76ers", player: null, bookPlayer: null, playerId: null, line: null, alt: false, american: -230, decimal: 1.435, readAt: "2026-12-01T04:34:10.002Z" } ],
  removed: [ { event: EVENT, market: "spread", book: "fanduel", outcome: "Memphis Grizzlies", player: null, bookPlayer: null, playerId: null, line: 6.5, alt: true } ],
  events: { added: [ { id: "ev_Q2b8...", league: "nba", sport: "basketball", start: "...", home: "...", away: "...", status: "upcoming" } ], removed: [ "ev_7Hn3..." ] },
};

// "A `sub` reads `<channel>|<leagues>|<markets>|<books>` ... with `*` for "all"".
const SUB = "odds|nba|*|*";
const snapshot = (data, sub = SUB) => ({ type: "snapshot", sub, serverNow: data.serverNow, data: clone(data) });
const changes = (body, sub = SUB) => ({ type: "changes", sub, prices: [], removed: [], ...clone(body) });

function oddsBoard() {
  const board = new Board(SUB);
  assert.equal(board.apply(snapshot(ODDS_BODY)), true);
  return board;
}

const dkPhilly = { event: EVENT, market: "moneyline", book: "draftkings", outcome: "Philadelphia 76ers", alt: false };
const fdGrizzliesAlt = { event: EVENT, market: "spread", book: "fanduel", outcome: "Memphis Grizzlies", line: 6.5, alt: true };
const maxeyOver = { event: EVENT, market: "points", book: "fanduel", outcome: "Over", player: "Tyrese Maxey", bookPlayer: "Tyrese Maxey", line: 27.5, alt: false };

test("snapshot: every price of the docs' odds body, flat, with its game, market and book", () => {
  const board = oddsBoard();
  assert.equal(board.channel, "odds");
  assert.equal(board.ready, true);
  assert.equal(board.size, 5);
  assert.deepEqual(board.price(dkPhilly), {
    event: EVENT, market: "moneyline", book: "draftkings",
    outcome: "Philadelphia 76ers", player: null, bookPlayer: null, playerId: null, line: null, alt: false, american: -225, decimal: 1.444, readAt: "2026-12-01T04:33:52.713Z",
  });
  assert.equal(board.price(maxeyOver).american, -114);
  assert.equal(board.price(maxeyOver).playerId, "pl_Qm4vT8rLx2Ka");
  const games = [...board.games()];
  assert.equal(games.length, 1);
  assert.equal(games[0].id, EVENT);
  assert.equal(games[0].home, "Philadelphia 76ers");
  assert.equal("markets" in games[0], false, "the game's own fields, with the prices held flat instead of nested");
  assert.equal(games[0].prices.length, 5);
});

test("changes from the docs: the price moves, the removal goes, the added game comes", () => {
  const board = oddsBoard();
  assert.equal(board.apply(changes(CHANGES)), true);
  assert.equal(board.serverNow, 1796101801000);
  const moved = board.price(dkPhilly);
  assert.equal(moved.american, -230);
  assert.equal(moved.decimal, 1.435);
  assert.equal(moved.readAt, "2026-12-01T04:34:10.002Z");
  assert.equal(board.price(fdGrizzliesAlt), undefined, "the removed price is gone");
  assert.equal(board.price({ ...fdGrizzliesAlt, outcome: "Philadelphia 76ers", line: -6.5 }).american, -110, "its other side stays");
  assert.equal(board.price(maxeyOver).american, -114, "what didn't move stays");
  assert.equal(board.size, 4);
  const games = [...board.games()];
  assert.deepEqual(games.map((game) => game.id), [EVENT, "ev_Q2b8..."]);
  assert.deepEqual(games[1].prices, [], "\"All their prices are already in prices\": this one has none in the example");
});

test("a price named in removed and prices in one frame stays, at its new number (removed before prices)", () => {
  // "Apply `removed` before `prices` in every `changes` frame." A frame can name one price in both when a
  // game is sent whole again; applied the other way round, the price just sent would be deleted.
  const board = oddsBoard();
  const again = { ...CHANGES.prices[0], american: -240, decimal: 1.417 };
  const removal = { ...again };
  delete removal.american;
  delete removal.decimal;
  delete removal.readAt;
  board.apply(changes({ prices: [again], removed: [removal] }));
  assert.equal(board.price(dkPhilly)?.american, -240);
});

test("a player whose standard name changes: a removal and an addition in one frame", () => {
  // The docs' case: "A player whose standard name changes comes as a removal and an addition in one frame".
  const board = oddsBoard();
  const old = { event: EVENT, market: "points", book: "fanduel", outcome: "Over", player: "Tyrese Maxey", bookPlayer: "Tyrese Maxey", playerId: "pl_Qm4vT8rLx2Ka", line: 27.5, alt: false };
  const renamed = { ...old, player: "Tyrese Maxey Jr.", american: -114, decimal: 1.877, readAt: "2026-12-01T05:01:12.408Z" };
  board.apply(changes({ prices: [renamed], removed: [old] }));
  assert.equal(board.price(maxeyOver), undefined);
  assert.equal(board.price({ ...maxeyOver, player: "Tyrese Maxey Jr." }).american, -114);
  assert.equal(board.find({ event: EVENT, market: "points" }).length, 1);
});

test("a game sent whole again (in events.removed and events.added) keeps only what the frame sends", () => {
  // "A game can be in both lists when it left and came back, or when we send it whole again ... the order
  // above drops what you held of it and takes it again from `prices`."
  const board = oddsBoard();
  const header = { id: EVENT, league: "nba", sport: "basketball", start: "2026-12-02T00:10:00.000Z", home: "Philadelphia 76ers", away: "Memphis Grizzlies", status: "upcoming" };
  board.apply(changes({ prices: clone(CHANGES.prices), removed: [], events: { added: [header], removed: [EVENT] } }));
  assert.equal(board.size, 1, "the game's old prices are dropped");
  assert.equal(board.price(dkPhilly).american, -230, "and its new ones taken from prices");
  assert.deepEqual([...board.games()].map((game) => game.id), [EVENT]);
});

test("events.added for a game already held replaces the game and keeps its prices", () => {
  // "On the WebSocket a game you already hold can come here again on its own: its start time or its names
  // changed. Replace the game, keep its prices."
  const board = oddsBoard();
  const moved = { id: EVENT, league: "nba", sport: "basketball", start: "2026-12-02T00:40:00.000Z", home: "Philadelphia 76ers", away: "Memphis Grizzlies", status: "upcoming" };
  board.apply(changes({ events: { added: [moved], removed: [] } }));
  const [game] = [...board.games()];
  assert.equal(game.start, "2026-12-02T00:40:00.000Z");
  assert.equal(game.prices.length, 5);
});

test("events.removed drops the game and every price it had", () => {
  const board = oddsBoard();
  board.apply(changes({ events: { added: [], removed: [EVENT] } }));
  assert.equal(board.size, 0);
  assert.deepEqual([...board.games()], []);
});

test("a removal for a price never seen is ignored", () => {
  // "A merged frame can name a price in `removed` that you never saw ... ignore it."
  const board = oddsBoard();
  board.apply(changes({ removed: [{ ...CHANGES.removed[0], book: "betmgm" }] }));
  assert.equal(board.size, 5);
});

test("bookPlayer is in the key: one player printed two ways by one book is two prices", () => {
  // "Keep `bookPlayer` in the key: one book can print one player two ways at one line".
  const board = oddsBoard();
  const second = { event: EVENT, market: "points", book: "fanduel", outcome: "Over", player: "Tyrese Maxey", bookPlayer: "T. Maxey", playerId: "pl_Qm4vT8rLx2Ka", line: 27.5, alt: false, american: -120, decimal: 1.833, readAt: "2026-12-01T05:02:00.000Z" };
  board.apply(changes({ prices: [second] }));
  assert.equal(board.price(maxeyOver).american, -114);
  assert.equal(board.price({ ...maxeyOver, bookPlayer: "T. Maxey" }).american, -120);
  assert.equal(board.find({ market: "points", player: "Tyrese Maxey" }).length, 2);
});

test("a bookPlayer left out counts as equal to player: in a lookup, a removal and a price", () => {
  // The `since` section: identity holds "`bookPlayer` where it differs from `player`".
  const maxeyNoBookPlayer = { event: EVENT, market: "points", book: "fanduel", outcome: "Over", player: "Tyrese Maxey", line: 27.5, alt: false };
  let board = oddsBoard();
  assert.equal(board.price(maxeyNoBookPlayer)?.american, -114, "found without naming bookPlayer");
  assert.equal(board.price({ ...maxeyNoBookPlayer, bookPlayer: null })?.american, -114, "null is the same as left out");
  assert.equal(board.price({ ...maxeyNoBookPlayer, bookPlayer: "T. Maxey" }), undefined, "a different spelling is another price");

  // A removal that leaves bookPlayer out removes the price whose bookPlayer is its player.
  board.apply(changes({ removed: [{ ...maxeyNoBookPlayer, playerId: "pl_Qm4vT8rLx2Ka" }] }));
  assert.equal(board.price(maxeyOver), undefined);
  assert.equal(board.size, 4);

  // A price that leaves bookPlayer out replaces the one held for the same line, rather than sitting beside it.
  board = oddsBoard();
  board.apply(changes({ prices: [{ ...maxeyNoBookPlayer, playerId: "pl_Qm4vT8rLx2Ka", american: -120, decimal: 1.833, readAt: "2026-12-01T05:02:00.000Z" }] }));
  assert.equal(board.size, 5);
  assert.equal(board.price(maxeyOver).american, -120);
});

test("live: a bookPlayer left out counts as equal to player too", () => {
  const board = new Board("live|*|*|*");
  const game = { book: "bet365", league: "nba", event: "ev_8sKq2LwPzT4mXv1R", home: "Sacramento Kings", away: "New Orleans Pelicans", start: "2026-12-01T03:10:00.000Z", readAt: "2026-12-01T05:09:59.520Z", ageMs: 480 };
  const prop = { market: "points", outcome: "Over", player: "De'Aaron Fox", bookPlayer: "De'Aaron Fox", playerId: "pl_fox", line: 24.5, american: -110, decimal: 1.909, readAt: "2026-12-01T05:09:59.519Z" };
  board.apply(snapshot({ serverNow: 1, count: 1, games: [{ ...game, prices: [prop] }] }, "live|*|*|*"));
  const line = { book: "bet365", league: "nba", home: "Sacramento Kings", away: "New Orleans Pelicans", start: "2026-12-01T03:10:00.000Z", market: "points", outcome: "Over", player: "De'Aaron Fox", line: 24.5 };
  assert.equal(board.price(line)?.american, -110);
  board.apply(changes({ removed: [{ ...line, event: game.event, playerId: "pl_fox" }] }, "live|*|*|*"));
  assert.equal(board.size, 0);
});

test("price() reads the whole key; find() matches the fields given", () => {
  const board = oddsBoard();
  assert.equal(board.price({ event: EVENT, market: "moneyline", book: "draftkings", outcome: "Philadelphia 76ers" }), undefined,
    "alt left out counts as null, and this price's alt is false");
  assert.deepEqual(board.find({ event: EVENT, market: "moneyline" }).map((price) => price.american).sort(), [-225, 175]);
  assert.deepEqual(board.find({ book: "fanduel", alt: true }).map((price) => price.line).sort(), [-6.5, 6.5]);
  assert.equal(board.find({ event: "ev_nope" }).length, 0);
});

test("another snapshot for the same sub replaces the copy", () => {
  // "If another ever comes for the same `sub`, replace your copy with it."
  const board = oddsBoard();
  const smaller = clone(ODDS_BODY);
  smaller.events[0].markets = [smaller.events[0].markets[0]];
  board.apply(snapshot(smaller));
  assert.equal(board.size, 2);
  assert.equal(board.price(maxeyOver), undefined);
});

test("frames for other subs, other types, and changes before any snapshot are ignored", () => {
  const board = new Board(SUB);
  assert.equal(board.apply(changes(CHANGES)), false, "no copy to apply changes to before the snapshot");
  assert.equal(board.apply(snapshot(ODDS_BODY, "odds|nba|*|*|stamps")), false, "a sub of its own");
  assert.equal(board.apply({ type: "subscribed", sub: SUB }), false);
  assert.equal(board.apply({ type: "pong", serverNow: 1 }), false);
  assert.equal(board.ready, false);
  assert.equal(board.apply(snapshot(ODDS_BODY)), true);
  assert.equal(board.apply(changes(CHANGES, "odds|nhl|*|*")), false);
  assert.equal(board.price(dkPhilly).american, -225);
});

test("a board without a sub follows the first snapshot's", () => {
  const board = new Board();
  assert.equal(board.apply(changes(CHANGES)), false);
  board.apply(snapshot(ODDS_BODY, "odds|nba|moneyline,spread,total|*"));
  assert.equal(board.sub, "odds|nba|moneyline,spread,total|*");
  assert.equal(board.apply(snapshot(ODDS_BODY, "odds|nfl|*|*")), false);
});

// ---- live ----

const LIVE_SUB = "live|*|*|*";
// The docs' `GET /v1/feed/live` example, word for word.
const LIVE_BODY = {
  serverNow: 1796101800000,
  count: 1,
  games: [ {
    book: "bet365", league: "nba", event: "ev_8sKq2LwPzT4mXv1R", home: "Sacramento Kings", away: "New Orleans Pelicans",
    start: "2026-12-01T03:10:00.000Z", readAt: "2026-12-01T05:09:59.520Z", ageMs: 480,
    prices: [ { market: "moneyline", outcome: "Sacramento Kings", player: null, bookPlayer: null, playerId: null, line: null, american: -140, decimal: 1.714, readAt: "2026-12-01T05:09:59.519Z" } ] } ],
};
const LIVE_GAME = { book: "bet365", league: "nba", event: "ev_8sKq2LwPzT4mXv1R", home: "Sacramento Kings", away: "New Orleans Pelicans", start: "2026-12-01T03:10:00.000Z" };
// A live `changes` price has, per the docs' table: book, league, event, home, away, start, market, outcome,
// player, bookPlayer, playerId, line, american, decimal, readAt. The docs show no example frame for live; these
// are built from that list.
const livePrice = (outcome, american, decimal) => ({ ...LIVE_GAME, market: "moneyline", outcome, player: null, bookPlayer: null, playerId: null, line: null, american, decimal, readAt: "2026-12-01T05:10:04.000Z" });
const liveLine = (outcome) => ({ book: "bet365", league: "nba", home: "Sacramento Kings", away: "New Orleans Pelicans", start: "2026-12-01T03:10:00.000Z", market: "moneyline", outcome });

test("live: the snapshot, a moved price, a new one, a score, then a removal", () => {
  const board = new Board(LIVE_SUB);
  board.apply(snapshot(LIVE_BODY, LIVE_SUB));
  assert.equal(board.channel, "live");
  assert.equal(board.price(liveLine("Sacramento Kings")).american, -140);
  assert.equal(board.price(liveLine("Sacramento Kings")).event, "ev_8sKq2LwPzT4mXv1R");

  board.apply(changes({
    prices: [livePrice("Sacramento Kings", -150, 1.667), livePrice("New Orleans Pelicans", 120, 2.2)],
    scores: [{ ...LIVE_GAME, score: { home: 54, away: 49 } }],
  }, LIVE_SUB));
  assert.equal(board.price(liveLine("Sacramento Kings")).american, -150);
  assert.equal(board.price(liveLine("New Orleans Pelicans")).american, 120);
  let [game] = [...board.games()];
  assert.deepEqual(game.score, { home: 54, away: 49 });
  assert.equal(game.ageMs, 480, "a score changes the game's score, not the rest of it");
  assert.equal(game.prices.length, 2);

  const removal = { ...LIVE_GAME, market: "moneyline", outcome: "Sacramento Kings", player: null, bookPlayer: null, playerId: null, line: null };
  board.apply(changes({ removed: [removal] }, LIVE_SUB));
  assert.equal(board.price(liveLine("Sacramento Kings")), undefined);
  [game] = [...board.games()];
  assert.equal(game.prices.length, 1);
});

test("live: a price in removed and prices in one frame stays (a game sent again)", () => {
  const board = new Board(LIVE_SUB);
  board.apply(snapshot(LIVE_BODY, LIVE_SUB));
  const removal = { ...LIVE_GAME, market: "moneyline", outcome: "Sacramento Kings", player: null, bookPlayer: null, playerId: null, line: null };
  board.apply(changes({ removed: [removal], prices: [livePrice("Sacramento Kings", -145, 1.69)] }, LIVE_SUB));
  assert.equal(board.price(liveLine("Sacramento Kings"))?.american, -145);
});

test("live: a game first seen in a changes frame, and a score with null", () => {
  const board = new Board(LIVE_SUB);
  board.apply(snapshot(LIVE_BODY, LIVE_SUB));
  const other = { book: "fanduel", league: "nba", event: "ev_8sKq2LwPzT4mXv1R", home: "SAC Kings", away: "NO Pelicans", start: "2026-12-01T03:10:30.000Z" };
  board.apply(changes({ prices: [{ ...livePrice("SAC Kings", -155, 1.645), ...other }], scores: [{ ...other, score: null }] }, LIVE_SUB));
  const games = [...board.games()];
  assert.equal(games.length, 2, "one entry per book per game");
  assert.equal(games[1].book, "fanduel");
  assert.equal(games[1].score, null, "\"`score` is `null` when the book gives none\"");
  assert.equal(board.find({ event: "ev_8sKq2LwPzT4mXv1R", outcome: "SAC Kings" }).length, 1);
});

// ---- depth ----

const DEPTH_SUB = "depth|nba|moneyline|*";
// The docs' depth example, as the league route's body (`events: [ { ...event, ladders } ]`, as the docs say).
const LADDER = { book: "novig", market: "moneyline", outcome: "Philadelphia 76ers", player: null, bookPlayer: null, playerId: null, line: null,
  readAt: "2026-12-01T05:10:25.571Z", totalDollars: 19314.62,
  levels: [ { american: -190, decimal: 1.52671756, dollars: 18184.46, orders: 3, largest: 17728.81 },
            { american: -194, decimal: 1.51515152, dollars: 1130.16, orders: 3, largest: 717 } ] };
const DEPTH_BODY = {
  serverNow: 1796101800000,
  feeds: { novig: { feedAt: "2026-12-01T05:10:24.745Z", ageMs: 2043 } },
  count: 1,
  events: [ { id: EVENT, league: "nba", sport: "basketball", home: "Philadelphia 76ers", away: "Memphis Grizzlies", status: "upcoming", ladders: [LADDER] } ],
};
const ladderLine = { event: EVENT, book: "novig", market: "moneyline", outcome: "Philadelphia 76ers" };

test("depth: a ladder is replaced whole, and removed", () => {
  const board = new Board(DEPTH_SUB);
  board.apply(snapshot(DEPTH_BODY, DEPTH_SUB));
  assert.equal(board.price(ladderLine).totalDollars, 19314.62);
  const [game] = [...board.games()];
  assert.equal("ladders" in game, false);
  assert.equal(game.prices.length, 1);

  // "An order book ladder is pushed whole when any of its levels moves."
  const moved = { ...clone(LADDER), event: EVENT, totalDollars: 18184.46, levels: [clone(LADDER.levels[0])] };
  board.apply(changes({ prices: [moved] }, DEPTH_SUB));
  assert.deepEqual(board.price(ladderLine).levels, [LADDER.levels[0]]);

  board.apply(changes({ removed: [{ event: EVENT, book: "novig", market: "moneyline", outcome: "Philadelphia 76ers", player: null, bookPlayer: null, playerId: null, line: null }] }, DEPTH_SUB));
  assert.equal(board.price(ladderLine), undefined);
  assert.equal(board.size, 0);
});

test("an unknown channel is an error, not a guess", () => {
  assert.throws(() => new Board("props|nba|*|*"), /doesn't know the "props" channel/);
});
