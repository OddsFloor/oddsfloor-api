// REST client tests. No network: `fetch` is replaced, or answered by a server on this machine (127.0.0.1).

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { Client, OddsFloorError, VERSION } from "../dist/index.js";

const KEY = "ofk_test_not_a_real_key";
const BASE = "https://api.oddsfloor.com";

// Replaces global fetch for one test. `answer(call)` returns a Response (or a promise of one). It always puts
// back the real fetch, so a test can mock more than once.
const REAL_FETCH = globalThis.fetch;
function mockFetch(t, answer = () => json({ serverNow: 1 })) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const call = { url: String(url), init, n: calls.length + 1 };
    calls.push(call);
    return answer(call);
  };
  t.after(() => {
    globalThis.fetch = REAL_FETCH;
  });
  return calls;
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const client = () => new Client({ apiKey: KEY });

test("the version matches package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);
});

test("the key: from the options, from a string, from ODDSFLOOR_KEY, or a clear error", (t) => {
  const saved = process.env.ODDSFLOOR_KEY;
  t.after(() => {
    if (saved === undefined) delete process.env.ODDSFLOOR_KEY;
    else process.env.ODDSFLOOR_KEY = saved;
  });
  delete process.env.ODDSFLOOR_KEY;
  // One error class: a missing key is an OddsFloorError too, with no status (nothing was asked).
  assert.throws(() => new Client(), (error) => error instanceof OddsFloorError && /No API key.*ODDSFLOOR_KEY/.test(error.message) && error.status === undefined);
  assert.throws(() => new Client({ apiKey: "" }), (error) => error instanceof OddsFloorError && /No API key/.test(error.message));
  process.env.ODDSFLOOR_KEY = "ofk_from_env";
  const calls = mockFetch(t);
  return new Client().me().then(() => {
    assert.equal(calls[0].init.headers["x-api-key"], "ofk_from_env");
    assert.equal(new Client("ofk_string").baseUrl, BASE);
  });
});

test("every request: GET, the key in x-api-key, asking for gzip", async (t) => {
  const calls = mockFetch(t);
  await client().me();
  assert.equal(calls[0].url, `${BASE}/v1/feed/me`);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers["x-api-key"], KEY);
  assert.equal(calls[0].init.headers["accept-encoding"], "gzip");
  assert.equal(calls[0].init.headers["user-agent"], `oddsfloor-js/${VERSION}`);
  assert.ok(calls[0].init.signal instanceof AbortSignal, "every request has a timeout");
  assert.equal(calls[0].init.redirect, "manual", "fetch never follows a redirect on its own");
});

test("baseUrl is overridable, and a trailing slash is dropped", async (t) => {
  const calls = mockFetch(t);
  await new Client({ apiKey: KEY, baseUrl: "http://127.0.0.1:9999/" }).books();
  assert.equal(calls[0].url, "http://127.0.0.1:9999/v1/feed/books");
  assert.throws(() => new Client({ apiKey: KEY, baseUrl: "api.oddsfloor.com" }), /baseUrl/);
});

test("timeoutMs: milliseconds, checked; the old timeout option is refused by name", () => {
  assert.equal(new Client({ apiKey: KEY }).timeoutMs, 30000);
  assert.equal(new Client({ apiKey: KEY, timeoutMs: 1500 }).timeoutMs, 1500);
  assert.throws(() => new Client({ apiKey: KEY, timeout: 30 }), { name: "TypeError", message: /timeoutMs, not timeout/ });
  for (const bad of [0, -1, Number.NaN, Infinity, "30000", 3_000_000_000]) {
    assert.throws(() => new Client({ apiKey: KEY, timeoutMs: bad }), /timeoutMs is a number of milliseconds/, String(bad));
  }
  assert.throws(() => new Client({ apiKey: KEY, retryOn429: "no" }), /retryOn429 is true or false/);
});

test("the exact URL of every route", async (t) => {
  const calls = mockFetch(t);
  const c = client();
  const id = "ev_rJFfJLTKdTwq61rm";
  const cases = [
    [() => c.me(), "/v1/feed/me"],
    [() => c.books(), "/v1/feed/books"],
    [() => c.leagues(), "/v1/feed/leagues"],
    [() => c.events(), "/v1/feed/events"],
    [() => c.events({ league: ["nba", "nhl"], status: "upcoming" }), "/v1/feed/events?league=nba,nhl&status=upcoming"],
    [() => c.odds("nba", { markets: ["moneyline", "spread", "total"] }), "/v1/feed/odds?league=nba&markets=moneyline,spread,total"],
    [
      () => c.odds(["nfl", "ncaaf"], { markets: "moneyline", books: ["draftkings", "fanduel", "pinnacle"], stamps: true, names: true, links: true, state: "pa", since: "lx9k2a7f.1z3k" }),
      "/v1/feed/odds?league=nfl,ncaaf&markets=moneyline&books=draftkings,fanduel,pinnacle&stamps=1&names=1&links=1&state=pa&since=lx9k2a7f.1z3k",
    ],
    // The docs' own examples: `GET /v1/feed/odds?league=nfl&stamps=1&since=0`. `since: 0` is sent, not dropped.
    [() => c.odds("nfl", { stamps: true, since: 0 }), "/v1/feed/odds?league=nfl&stamps=1&since=0"],
    // A `+` in a market name is sent as %2B: a bare `+` in a query reads as a space.
    [() => c.odds("nba", { markets: ["points+rebounds+assists", "points"] }), "/v1/feed/odds?league=nba&markets=points%2Brebounds%2Bassists,points"],
    [() => c.odds("nba", { stamps: false, links: false, books: undefined }), "/v1/feed/odds?league=nba"],
    [() => c.eventOdds(id), `/v1/feed/odds/${id}`],
    [() => c.eventOdds(id, { markets: "spread", books: "pinnacle", stamps: true, names: true, state: "nj" }), `/v1/feed/odds/${id}?markets=spread&books=pinnacle&stamps=1&names=1&state=nj`],
    [() => c.history(id, { markets: "spread", books: "pinnacle", limit: 20000 }), `/v1/feed/history/${id}?markets=spread&books=pinnacle&limit=20000`],
    [() => c.live(), "/v1/feed/live"],
    [() => c.live({ league: "nba", books: ["draftkings", "fanduel"], markets: "moneyline,total", stamps: true, links: true, state: "pa" }), "/v1/feed/live?league=nba&books=draftkings,fanduel&markets=moneyline,total&stamps=1&links=1&state=pa"],
    [() => c.scores({ league: "nba,ncaab", eventId: ["ev_8sKq2LwPzT4mXv1R", "ev_b"] }), "/v1/feed/scores?league=nba,ncaab&eventId=ev_8sKq2LwPzT4mXv1R,ev_b"],
    [() => c.injuries({ league: ["nba", "nfl"], team: "Atlanta Hawks" }), "/v1/feed/injuries?league=nba,nfl&team=Atlanta%20Hawks"],
    [() => c.depth({ league: "nba", markets: ["moneyline", "spread", "total"], books: "novig" }), "/v1/feed/depth?league=nba&markets=moneyline,spread,total&books=novig"],
    [() => c.depth({ eventId: id, books: ["kalshi"] }), `/v1/feed/depth/${id}?books=kalshi`],
    [() => c.uptime(), "/v1/feed/uptime"],
    [() => c.uptime({ books: ["pinnacle", "draftkings"] }), "/v1/feed/uptime?books=pinnacle,draftkings"],
    // An id is one path segment, whatever it holds.
    [() => c.eventOdds("ev/x?y"), "/v1/feed/odds/ev%2Fx%3Fy"],
    // `extra`: a param the docs add later, sent as given after the rest. An array is a comma list.
    [() => c.odds("nba", { markets: "moneyline", extra: { newParam: "a b", list: ["x", "y+z"], gone: undefined, zero: 0 } }), "/v1/feed/odds?league=nba&markets=moneyline&newParam=a%20b&list=x,y%2Bz&zero=0"],
    [() => c.me({ extra: { verbose: 1 } }), "/v1/feed/me?verbose=1"],
    [() => c.books({ extra: {} }), "/v1/feed/books"],
    [() => c.leagues({ extra: { sport: "hockey" } }), "/v1/feed/leagues?sport=hockey"],
    [() => c.depth({ eventId: id, extra: { side: "bid" } }), `/v1/feed/depth/${id}?side=bid`],
  ];
  for (const [call, path] of cases) {
    calls.length = 0;
    await call();
    assert.equal(calls[0].url, `${BASE}${path}`);
  }
});

test("a param the docs don't name, or a missing one, fails before any request", async (t) => {
  const calls = mockFetch(t);
  const c = client();
  assert.throws(() => c.odds("nba", { market: "moneyline" }), { name: "TypeError", message: /odds\(\) doesn't take "market"/ });
  // `status` isn't one of the odds params in the docs' table.
  assert.throws(() => c.odds("nba", { status: 1 }), /doesn't take "status"/);
  assert.throws(() => c.eventOdds("ev_x", { links: true }), /doesn't take "links"/);
  assert.throws(() => c.events({ leagues: "nba" }), /doesn't take "leagues"/);
  assert.throws(() => c.odds(), /needs a league/);
  assert.throws(() => c.odds([]), /needs a league/);
  assert.throws(() => c.odds("nba", { books: [] }), /books is empty/);
  assert.throws(() => c.odds("nba", { stamps: "yes" }), /stamps is true or false/);
  assert.throws(() => c.eventOdds(""), /needs an eventId/);
  assert.throws(() => c.history(), /needs an eventId/);
  assert.throws(() => c.depth({}), /needs a league or an eventId/);
  assert.throws(() => c.depth({ league: "nba", eventId: "ev_x" }), /league or eventId, not both/);
  // `extra` can't send a name the method already takes, or be anything but an object.
  assert.throws(() => c.odds("nba", { extra: { markets: "moneyline" } }), /markets is one of its own params/);
  assert.throws(() => c.odds("nba", { extra: { league: "nfl" } }), /league is one of its own params/);
  assert.throws(() => c.depth({ league: "nba", extra: { eventId: "ev_x" } }), /eventId is one of its own params/);
  assert.throws(() => c.odds("nba", { extra: "since=0" }), /extra is an object/);
  assert.throws(() => c.me({ verbose: 1 }), /me\(\) doesn't take "verbose"/);
  assert.equal(calls.length, 0);
});

test("a one-value param (team, state, status) refuses a list, as Python does", async (t) => {
  const calls = mockFetch(t);
  const c = client();
  assert.throws(() => c.injuries({ team: ["Atlanta Hawks", "Boston Celtics"] }), { name: "TypeError", message: /team is one value/ });
  assert.throws(() => c.odds("nba", { links: true, state: ["pa", "nj"] }), /state is one value/);
  assert.throws(() => c.events({ status: ["live"] }), /status is one value/);
  assert.equal(calls.length, 0);
});

test("the answer comes back untouched, fields we don't describe included", async (t) => {
  const body = { serverNow: 1796101800000, count: 0, events: [], somethingNew: { a: [1, 2] } };
  mockFetch(t, () => json(body));
  assert.deepEqual(await client().odds("nba"), body);
});

test("errors carry the status, the docs' error sentence and the raw body", async (t) => {
  const cases = [
    [400, { error: "league is required" }],
    [401, { error: "this key is past its end date" }],
    [403, { error: "live prices aren't on your key" }],
    [404, { error: "no such event" }],
    [405, { error: "GET only" }],
    [409, { error: "the game has started: use /v1/feed/live" }],
    [503, { error: "that game couldn't be read this moment" }],
  ];
  for (const [status, body] of cases) {
    const calls = mockFetch(t, () => json(body, status));
    const error = await client().eventOdds("ev_x").catch((e) => e);
    assert.ok(error instanceof OddsFloorError, `status ${status}`);
    assert.equal(error.name, "OddsFloorError");
    assert.equal(error.status, status);
    assert.equal(error.message, body.error);
    assert.equal(error.body, JSON.stringify(body));
    assert.equal(error.retryAfter, null);
    assert.equal(calls.length, 1, `status ${status} is not retried`);
  }
});

test("an error body that isn't JSON keeps the raw text", async (t) => {
  mockFetch(t, () => new Response("<html>bad gateway</html>", { status: 502 }));
  const error = await client().me().catch((e) => e);
  assert.ok(error instanceof OddsFloorError);
  assert.equal(error.status, 502);
  assert.equal(error.message, "HTTP 502");
  assert.equal(error.body, "<html>bad gateway</html>");
});

test("429 with retry-after: waits that long, then asks once more", async (t) => {
  const started = Date.now();
  const calls = mockFetch(t, (call) =>
    call.n === 1 ? json({ error: "over your per-minute limit" }, 429, { "retry-after": "1" }) : json({ serverNow: 2 }),
  );
  const answer = await client().leagues();
  assert.deepEqual(answer, { serverNow: 2 });
  assert.equal(calls.length, 2);
  assert.ok(Date.now() - started >= 950, "it waited the second retry-after asked for");
  assert.equal(calls[1].url, calls[0].url);
});

test("429: the wait is capped at 60 seconds, however long retry-after is", async (t) => {
  // setTimeout is watched for waits of a minute or more (the 429 wait), which fire at once instead.
  const waits = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms >= 60_000) {
      waits.push(ms);
      return realSetTimeout(fn, 0, ...args);
    }
    return realSetTimeout(fn, ms, ...args);
  };
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
  });
  for (const header of ["3600", "3000000"]) {
    waits.length = 0;
    const calls = mockFetch(t, (call) => (call.n === 1 ? json({ error: "over your per-minute limit" }, 429, { "retry-after": header }) : json({ serverNow: 2 })));
    assert.deepEqual(await client().me(), { serverNow: 2 });
    assert.deepEqual(waits, [60_000], `retry-after ${header}: one wait of 60 s`);
    assert.equal(calls.length, 2);
  }
});

test("retryOn429: false throws the 429 at once", async (t) => {
  const calls = mockFetch(t, () => json({ error: "over your per-minute limit" }, 429, { "retry-after": "0" }));
  const error = await new Client({ apiKey: KEY, retryOn429: false }).me().catch((e) => e);
  assert.ok(error instanceof OddsFloorError);
  assert.equal(error.status, 429);
  assert.equal(error.retryAfter, 0);
  assert.equal(calls.length, 1, "no wait, no second try");
});

test("429 twice, or 429 without retry-after, is thrown with retryAfter", async (t) => {
  let calls = mockFetch(t, () => json({ error: "over your per-minute limit" }, 429, { "retry-after": "0" }));
  let error = await client().leagues().catch((e) => e);
  assert.equal(error.status, 429);
  assert.equal(error.retryAfter, 0);
  assert.equal(error.message, "over your per-minute limit");
  assert.equal(calls.length, 2, "one wait and one more try, no more");

  calls = mockFetch(t, () => json({ error: "over your per-minute limit" }, 429));
  error = await client().leagues().catch((e) => e);
  assert.equal(error.status, 429);
  assert.equal(error.retryAfter, null);
  assert.equal(calls.length, 1, "no retry-after: no silent retry");
});

test("no answer within timeoutMs: an OddsFloorError with no status, the timeout as its cause", async (t) => {
  mockFetch(t, (call) => new Promise((_resolve, reject) => {
    call.init.signal.addEventListener("abort", () => reject(call.init.signal.reason));
  }));
  const error = await new Client({ apiKey: KEY, timeoutMs: 50 }).me().catch((e) => e);
  assert.ok(error instanceof OddsFloorError, String(error));
  assert.equal(error.status, undefined);
  assert.match(error.message, /timed out: no bytes arrived for 50 ms/);
  assert.equal(error.cause.name, "TimeoutError");
});

// A server on this machine for one test: `handler(req, res, n)` answers request n.
async function local(t, handler) {
  let n = 0;
  const server = createServer((req, res) => handler(req, res, ++n));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${server.address().port}`, hits: () => n };
}

test("timeoutMs is an idle timer: a body that keeps arriving isn't cut off, one that stalls is", { timeout: 10_000 }, async (t) => {
  const body = JSON.stringify({ serverNow: 1, events: [], pad: "x".repeat(50) });
  const pieces = body.match(/.{1,10}/g);
  // A piece every 100 ms for about 700 ms in all, with 300 ms allowed between bytes.
  const trickle = await local(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    let i = 0;
    const timer = setInterval(() => {
      res.write(pieces[i++]);
      if (i === pieces.length) {
        clearInterval(timer);
        res.end();
      }
    }, 100);
  });
  const started = Date.now();
  assert.deepEqual(await new Client({ apiKey: KEY, baseUrl: trickle.url, timeoutMs: 300 }).me(), JSON.parse(body));
  assert.ok(Date.now() - started >= 500, "the whole body took longer than timeoutMs, and still came");

  // Headers, half a body, then nothing.
  const stalled = await local(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"serverNow":');
  });
  const error = await new Client({ apiKey: KEY, baseUrl: stalled.url, timeoutMs: 300 }).me().catch((e) => e);
  assert.ok(error instanceof OddsFloorError, String(error));
  assert.equal(error.status, undefined);
  assert.match(error.message, /timed out: no bytes arrived for 300 ms/);

  // No headers at all.
  const silent = await local(t, () => {});
  const before = Date.now();
  const silence = await new Client({ apiKey: KEY, baseUrl: silent.url, timeoutMs: 300 }).me().catch((e) => e);
  assert.ok(silence instanceof OddsFloorError, String(silence));
  assert.match(silence.message, /timed out/);
  assert.ok(Date.now() - before < 3000);
});

test("a redirect is refused, never followed: the other host gets nothing", async (t) => {
  const other = await local(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"serverNow":1}');
  });
  const api = await local(t, (_req, res) => {
    res.writeHead(302, { location: `${other.url}/collect` });
    res.end();
  });
  const error = await new Client({ apiKey: KEY, baseUrl: api.url }).me().catch((e) => e);
  assert.ok(error instanceof OddsFloorError, String(error));
  assert.equal(error.status, 302);
  assert.ok(error.message.includes(`${other.url}/collect`), error.message);
  assert.equal(other.hits(), 0, "the key never reached the other host");
  assert.equal(api.hits(), 1);
});

test("a network failure is an OddsFloorError with no status, fetch's error as its cause", async () => {
  // A port that was just free: nothing listens there now.
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const error = await new Client({ apiKey: KEY, baseUrl: `http://127.0.0.1:${port}` }).me().catch((e) => e);
  assert.ok(error instanceof OddsFloorError, String(error));
  assert.equal(error.status, undefined);
  assert.ok(error.cause instanceof Error);
  assert.match(error.message, /GET http:\/\/127\.0\.0\.1:\d+\/v1\/feed\/me failed/);
});

test("a 200 whose body isn't JSON is an OddsFloorError with status 200 and the raw body", async (t) => {
  const api = await local(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html>maintenance</html>");
  });
  const error = await new Client({ apiKey: KEY, baseUrl: api.url }).me().catch((e) => e);
  assert.ok(error instanceof OddsFloorError, String(error));
  assert.equal(error.status, 200);
  assert.match(error.message, /isn't JSON/);
  assert.equal(error.body, "<html>maintenance</html>");
  assert.ok(error.cause instanceof SyntaxError);
});

// Real fetch against a server on this machine: what goes over the wire, and a real gzip body decoded.
test("over a real socket: the request line and headers as sent, and a gzip body decoded", async (t) => {
  const body = { serverNow: 1796101800000, count: 1, events: [{ id: "ev_rJFfJLTKdTwq61rm", markets: [] }] };
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    const zipped = gzipSync(JSON.stringify(body));
    res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip", "content-length": zipped.length });
    res.end(zipped);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const c = new Client({ apiKey: KEY, baseUrl: `http://127.0.0.1:${port}` });
  const answer = await c.odds("nba", { markets: ["moneyline", "points+rebounds"], stamps: true, since: 0 });
  assert.deepEqual(answer, body, "the gzip body came back decoded");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "GET");
  assert.equal(seen[0].url, "/v1/feed/odds?league=nba&markets=moneyline,points%2Brebounds&stamps=1&since=0");
  assert.equal(seen[0].headers["x-api-key"], KEY);
  assert.match(seen[0].headers["accept-encoding"], /gzip/);
});

test("over a real socket: a gzip error body is decoded into the error", async (t) => {
  const server = createServer((_req, res) => {
    const zipped = gzipSync(JSON.stringify({ error: "a league isn't on your key: nfl" }));
    res.writeHead(403, { "content-type": "application/json", "content-encoding": "gzip" });
    res.end(zipped);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const error = await new Client({ apiKey: KEY, baseUrl: `http://127.0.0.1:${port}` }).odds("nfl").catch((e) => e);
  assert.equal(error.status, 403);
  assert.equal(error.message, "a league isn't on your key: nfl");
});
