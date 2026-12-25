// The `since` helper, `oddsChanges()`, against the docs' "Only what changed: `since`" section. No network.

import test from "node:test";
import assert from "node:assert/strict";
import { Board, Client } from "../dist/index.js";

const REAL_FETCH = globalThis.fetch;
const EVENT = "ev_rJFfJLTKdTwq61rm";

// The docs' league body (moneyline only), as a full `since` answer: "the league body above plus `version`".
const full = (version) => ({
  serverNow: 1796101800000, version, full: true, count: 1,
  events: [ {
    id: EVENT, league: "nba", sport: "basketball", start: "2026-12-02T00:10:00.000Z",
    home: "Philadelphia 76ers", away: "Memphis Grizzlies", status: "upcoming",
    markets: [ { market: "moneyline", books: [ { book: "draftkings", prices: [
      { outcome: "Philadelphia 76ers", player: null, bookPlayer: null, playerId: null, line: null, alt: false, american: -225, decimal: 1.444, readAt: "2026-12-01T04:33:52.713Z" },
      { outcome: "Memphis Grizzlies", player: null, bookPlayer: null, playerId: null, line: null, alt: false, american: 175, decimal: 2.75, readAt: "2026-12-01T04:33:52.713Z" } ] } ] } ],
  } ],
});

// The docs' changes answer, word for word, minus its spread removal (this league copy holds no spread).
const CHANGED = {
  serverNow: 1796101801000, version: "lx9k2a7f.1z41", full: false,
  prices: [ { event: EVENT, market: "moneyline", book: "draftkings", outcome: "Philadelphia 76ers", player: null, bookPlayer: null, playerId: null, line: null, alt: false, american: -230, decimal: 1.435, readAt: "2026-12-01T04:34:10.002Z" } ],
  removed: [],
};

function serve(t, answers) {
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url).replace("https://api.oddsfloor.com", ""));
    const body = answers[urls.length - 1];
    assert.ok(body, `no answer set for ask ${urls.length}`);
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  t.after(() => {
    globalThis.fetch = REAL_FETCH;
  });
  return urls;
}

async function take(iterator, count) {
  const out = [];
  for (let i = 0; i < count; i++) out.push((await iterator.next()).value);
  return out;
}

test("since=0, then each version sent back; version null goes back to since=0", async (t) => {
  const urls = serve(t, [full("lx9k2a7f.1z3k"), CHANGED, full(null), full("lx9k2a7f.2a00")]);
  const client = new Client({ apiKey: "ofk_test_not_a_real_key" });
  const answers = await take(client.oddsChanges("nfl", { stamps: true, interval: 0 }), 4);
  // The docs' own two asks, then what "When it's not available ... Ask with `since=0` next time" means.
  assert.deepEqual(urls, [
    "/v1/feed/odds?league=nfl&stamps=1&since=0",
    "/v1/feed/odds?league=nfl&stamps=1&since=lx9k2a7f.1z3k",
    "/v1/feed/odds?league=nfl&stamps=1&since=lx9k2a7f.1z41",
    "/v1/feed/odds?league=nfl&stamps=1&since=0",
  ]);
  assert.deepEqual(answers[1], CHANGED, "each answer is yielded untouched");
});

test("the other params go out the same on every ask", async (t) => {
  const urls = serve(t, [full("v1"), CHANGED]);
  const client = new Client({ apiKey: "ofk_test_not_a_real_key" });
  await take(client.oddsChanges(["nba", "nhl"], { books: ["fanduel", "draftkings"], markets: "moneyline", interval: 0 }), 2);
  assert.deepEqual(urls, [
    "/v1/feed/odds?league=nba,nhl&markets=moneyline&books=fanduel,draftkings&since=0",
    "/v1/feed/odds?league=nba,nhl&markets=moneyline&books=fanduel,draftkings&since=v1",
  ]);
});

test("extra goes out on every ask, after since; it can't carry since or interval", async (t) => {
  const urls = serve(t, [full("v1"), CHANGED]);
  const client = new Client({ apiKey: "ofk_test_not_a_real_key" });
  await take(client.oddsChanges("nba", { markets: "moneyline", interval: 0, extra: { newParam: "x" } }), 2);
  assert.deepEqual(urls, [
    "/v1/feed/odds?league=nba&markets=moneyline&since=0&newParam=x",
    "/v1/feed/odds?league=nba&markets=moneyline&since=v1&newParam=x",
  ]);
  await assert.rejects(client.oddsChanges("nba", { extra: { since: "v9" } }).next(), /since is one of its own params/);
  await assert.rejects(client.oddsChanges("nba", { extra: { interval: 5 } }).next(), /interval is one of its own params/);
});

test("asks are spaced by interval", async (t) => {
  serve(t, [full("a"), CHANGED, CHANGED]);
  const client = new Client({ apiKey: "ofk_test_not_a_real_key" });
  const started = Date.now();
  await take(client.oddsChanges("nba", { interval: 0.2 }), 3);
  assert.ok(Date.now() - started >= 380, "three asks, two waits of 0.2 s");
});

test("a typo in the params fails at the first next(), before any ask", async (t) => {
  const urls = serve(t, []);
  const client = new Client({ apiKey: "ofk_test_not_a_real_key" });
  await assert.rejects(client.oddsChanges("nba", { market: "moneyline" }).next(), /doesn't take "market"/);
  assert.equal(urls.length, 0);
});

test("a Board kept current from the answers: full replaces, changes apply in the docs' order", async (t) => {
  serve(t, [full("a"), CHANGED, { ...full(null), events: [] }]);
  const client = new Client({ apiKey: "ofk_test_not_a_real_key" });
  const board = new Board();
  const line = { event: EVENT, market: "moneyline", book: "draftkings", outcome: "Philadelphia 76ers", alt: false };
  const answers = client.oddsChanges("nba", { interval: 0 });

  board.apply((await answers.next()).value);
  assert.equal(board.price(line).american, -225);
  assert.equal(board.size, 2);

  board.apply((await answers.next()).value);
  assert.equal(board.price(line).american, -230);
  assert.equal(board.serverNow, 1796101801000);

  // A `version: null` answer is the whole league: it replaces the copy (here, a league with no games left).
  board.apply((await answers.next()).value);
  assert.equal(board.size, 0);
});

test("a plain odds() answer is a whole league to a Board too", () => {
  const board = new Board();
  const body = full("x");
  delete body.version;
  delete body.full;
  assert.equal(board.apply(body), true);
  assert.equal(board.size, 2);
  assert.equal(board.apply({ ...CHANGED }), true);
  assert.throws(() => board.apply({ type: "snapshot", sub: "odds|nba|*|*", data: full("y") }), /follows REST answers/);
  assert.throws(() => new Board().apply({ serverNow: 1 }), /Not a frame or an odds answer/);
});
