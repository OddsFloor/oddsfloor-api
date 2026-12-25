// The MCP server, end to end: `node dist/cli.js mcp` spawned as a client would start it, spoken to over stdin and stdout,
// with a fake API on 127.0.0.1 standing in for api.oddsfloor.com (ODDSFLOOR_BASE_URL points the server at it). No network.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { bestPrices, compact, render } from "../dist/mcp-tools.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const OPENAPI = JSON.parse(readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"));
const SERVER_JSON = JSON.parse(readFileSync(new URL("../../server.json", import.meta.url), "utf8"));

const KEY = "ofk_mcp_test_key_8c1d9f3a";
const REVOKED = "ofk_revoked_key_0000aaaa";
const LIMITED = "ofk_limited_key_1111bbbb";
const NOW = 1796101800000;

const TOOL_NAMES = [
  "get_key_info", "list_books", "list_leagues", "list_events", "get_odds", "get_event_odds", "get_best_prices",
  "get_live_odds", "get_line_history", "get_exchange_depth", "get_book_uptime", "get_scores", "get_injuries",
];

// ---- the fake API ----

const price = (outcome, american, decimal, extra = {}) => ({
  outcome, player: null, bookPlayer: null, playerId: null, line: null, alt: false, american, decimal, readAt: "2026-12-01T04:33:52.713Z", ...extra,
});
const EVENT = { id: "ev_1", league: "nba", sport: "basketball", start: "2026-12-02T00:10:00.000Z", home: "Home Team", away: "Away Team", status: "upcoming" };
const ODDS_EVENT = {
  ...EVENT,
  markets: [
    { market: "moneyline", books: [
      { book: "book_a", prices: [price("Home Team", -150, 1.667), price("Away Team", 130, 2.3)] },
      { book: "book_b", prices: [price("Home Team", -140, 1.714), price("Away Team", 120, 2.2)] },
      { book: "book_c", prices: [price("Home Team", -140, 1.714), price("Away Team", 125, 2.25)] },
    ] },
    { market: "spread", books: [
      { book: "book_a", prices: [price("Home Team", -110, 1.909, { line: -3.5 }), price("Away Team", -110, 1.909, { line: 3.5 }), price("Home Team", 150, 2.5, { line: -7.5, alt: true })] },
      // book_b has -3.5 only as an alternate: it still counts at that line, which book_a posts as its main
      { book: "book_b", prices: [price("Home Team", -105, 1.952, { line: -3.5, alt: true }), price("Home Team", 160, 2.6, { line: -8.5, alt: true })] },
    ] },
    { market: "points", books: [
      { book: "book_a", prices: [price("Over", -114, 1.877, { player: "Some Player", bookPlayer: "Some Player", playerId: "pl_abc", line: 27.5 })] },
      { book: "book_b", prices: [price("Over", -105, 1.952, { player: "Some Player", bookPlayer: "S. Player", playerId: "pl_abc", line: 27.5 })] },
    ] },
  ],
};
const livePrices = (n) => Array.from({ length: n }, (_, i) => ({ market: "total", outcome: i % 2 ? "Over" : "Under", player: null, bookPlayer: null, playerId: null, line: 200 + i, american: -110, decimal: 1.909, readAt: "2026-12-01T05:09:59.519Z" }));
const liveGame = (event, n) => ({ book: "book_a", league: "nba", event, home: "Home Team", away: "Away Team", start: "2026-12-01T03:10:00.000Z", readAt: "2026-12-01T05:09:59.520Z", ageMs: 480, prices: livePrices(n) });

const BODIES = {
  "/v1/feed/me": { serverNow: NOW, key: { id: "k_1", name: "Test app", last4: KEY.slice(-4) }, status: "active", paidThrough: null, limits: { perMin: 300, usedThisMinute: 4 } },
  "/v1/feed/books": { serverNow: NOW, books: [{ key: "book_a", name: "Book A" }, { key: "book_b", name: "Book B" }] },
  "/v1/feed/leagues": { serverNow: NOW, leagues: [{ league: "nba", sport: "basketball", upcoming: 2, started: 1 }] },
  "/v1/feed/events": { serverNow: NOW, count: 1, events: [EVENT] },
  "/v1/feed/odds": { serverNow: NOW, count: 1, events: [ODDS_EVENT] },
  "/v1/feed/odds/ev_1": { serverNow: NOW, event: ODDS_EVENT },
  "/v1/feed/history/ev_1": { serverNow: NOW, event: EVENT, count: 2, prices: [{ book: "book_a", market: "moneyline", ...price("Away Team", 128, 2.28) }, { book: "book_a", market: "moneyline", ...price("Away Team", 130, 2.3) }] },
  "/v1/feed/live": { serverNow: NOW, count: 2, games: [liveGame("ev_9", 3), liveGame("ev_8", 2)] },
  "/v1/feed/injuries": { serverNow: "2026-12-21T12:46:34.819Z", count: 0, injuries: [] },
  "/v1/feed/depth": { serverNow: NOW, feeds: { book_x: { feedAt: null, ageMs: null } }, count: 1, events: [{ ...EVENT, ladders: [] }] },
  "/v1/feed/depth/ev_1": { serverNow: NOW, event: EVENT, feeds: {}, count: 0, ladders: [] },
  "/v1/feed/uptime": { serverNow: NOW, updatedAt: "2026-12-01T05:06:35.395Z", count: 0, books: [] },
};

function fakeApi(t) {
  const seen = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    seen.push({ method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers });
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    const key = req.headers["x-api-key"];
    if (key === REVOKED) return send(401, { error: "this key was revoked" });
    if (key === LIMITED) return send(429, { error: "over the limit" }, { "retry-after": "17" });
    if (key !== KEY) return send(401, { error: "no such key" });
    if (url.pathname === "/v1/feed/odds/ev_started") return send(409, { error: "this game has started" });
    if (url.pathname === "/v1/feed/scores") return send(403, { error: "live scores aren't on this key" });
    if (url.pathname === "/v1/feed/live" && url.searchParams.get("league") === "big") {
      return send(200, { serverNow: NOW, count: 3, games: [liveGame("ev_a", 120), liveGame("ev_b", 120), liveGame("ev_c", 120)] });
    }
    const body = BODIES[url.pathname];
    if (!body) return send(404, { error: "no such event" });
    send(200, body);
  });
  t.after(() => server.close());
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ base: `http://127.0.0.1:${server.address().port}`, seen })));
}

// ---- a session with the server ----

function start(t, env = {}) {
  const clean = { ...process.env };
  for (const k of ["ODDSFLOOR_KEY", "ODDSFLOOR_API_KEY", "ODDSFLOOR_BASE_URL", "ODDSFLOOR_MCP_MAX_CHARS"]) delete clean[k];
  const child = spawn(process.execPath, [CLI, "mcp"], { env: { ...clean, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "", stdout = "", stderr = "", next = 1;
  const waiting = new Map();
  const others = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    buf += chunk;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const msg = JSON.parse(line); // every line on stdout is one JSON message, or this throws
      if (msg && !Array.isArray(msg) && waiting.has(msg.id)) {
        waiting.get(msg.id)(msg);
        waiting.delete(msg.id);
      } else others.push(msg);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const write = (msg) => child.stdin.write(`${typeof msg === "string" ? msg : JSON.stringify(msg)}\n`);
  const request = (method, params, id = next++) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 10_000);
    waiting.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
  });
  const call = async (name, args) => {
    const msg = await request("tools/call", { name, arguments: args });
    assert.ok(msg.result, `tools/call ${name} answered ${JSON.stringify(msg.error)}`);
    const text = msg.result.content[0].text;
    return { result: msg.result, text, json: msg.result.isError ? null : JSON.parse(text) };
  };
  const waitFor = async (pred, what) => {
    for (let i = 0; i < 200; i++) {
      const hit = others.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`never saw ${what}`);
  };
  return {
    child, write, request, call, others, waitFor, exited,
    notify: (method, params) => write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }),
    close: () => { child.stdin.end(); return exited; },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
  };
}

const initialize = (s, version = "2025-06-18") =>
  s.request("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1" } });
const MODERN = (extra = {}) => ({ _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, ...extra } });

// ---- the tests ----

test("legacy handshake: initialize, tools/list, then a call that reaches the API with the key", async (t) => {
  const api = await fakeApi(t);
  const s = start(t, { ODDSFLOOR_API_KEY: KEY, ODDSFLOOR_BASE_URL: api.base });
  const init = await initialize(s);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.result.serverInfo, { name: "oddsfloor", title: "OddsFloor odds API", version: PKG.version });
  assert.ok(init.result.capabilities.tools);
  assert.match(init.result.instructions, /list_leagues/);
  s.notify("notifications/initialized");

  const list = await s.request("tools/list");
  const tools = list.result.tools;
  assert.deepEqual(tools.map((x) => x.name), TOOL_NAMES, "the same tools in the same order every time");
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object", tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.ok(tool.description.length > 40, tool.name);
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
  }
  assert.equal(list.result.resultType, undefined, "a legacy answer carries no modern fields");

  const { json, result } = await s.call("list_books", {});
  assert.equal(result.isError, undefined);
  assert.deepEqual(json.books.map((b) => b.key), ["book_a", "book_b"]);
  const hit = api.seen.at(-1);
  assert.equal(hit.method, "GET");
  assert.equal(hit.path, "/v1/feed/books");
  assert.equal(hit.headers["x-api-key"], KEY);
  assert.equal(hit.headers["accept-encoding"], "gzip");
  assert.equal(await s.close(), 0, "closing stdin ends the server, exit code 0");
});

test("a version the server doesn't know gets its newest one; a ping is answered", async (t) => {
  const s = start(t);
  const init = await initialize(s, "2099-01-01");
  assert.equal(init.result.protocolVersion, "2025-11-25");
  assert.deepEqual((await s.request("ping")).result, {});
});

test("modern (2026-07-28): server/discover, then tools/list and tools/call with no handshake, each carrying resultType", async (t) => {
  const api = await fakeApi(t);
  const s = start(t, { ODDSFLOOR_API_KEY: KEY, ODDSFLOOR_BASE_URL: api.base });
  const d = (await s.request("server/discover", MODERN())).result;
  assert.equal(d.resultType, "complete");
  assert.deepEqual(d.supportedVersions, ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
  assert.ok(d.capabilities.tools);
  assert.equal(d._meta["io.modelcontextprotocol/serverInfo"].name, "oddsfloor");
  assert.equal(typeof d.ttlMs, "number");
  assert.equal(d.cacheScope, "public");

  const list = (await s.request("tools/list", MODERN())).result;
  assert.equal(list.resultType, "complete");
  assert.equal(typeof list.ttlMs, "number");
  assert.equal(list.tools.length, TOOL_NAMES.length);

  const called = (await s.request("tools/call", { name: "list_leagues", arguments: {}, ...MODERN() })).result;
  assert.equal(called.resultType, "complete");
  assert.equal(JSON.parse(called.content[0].text).leagues[0].league, "nba");
});

test("modern: a protocol version the server doesn't speak is refused with -32022 and the versions it does", async (t) => {
  const s = start(t);
  const msg = await s.request("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2030-01-01" } });
  assert.equal(msg.error.code, -32022);
  assert.equal(msg.error.data.requested, "2030-01-01");
  assert.ok(msg.error.data.supported.includes("2026-07-28"));
});

test("no key: the tools are still listed, and a call says how to set the key, and the server keeps going", async (t) => {
  const s = start(t);
  await initialize(s);
  assert.equal((await s.request("tools/list")).result.tools.length, TOOL_NAMES.length);
  const { result, text } = await s.call("get_odds", { league: "nba" });
  assert.equal(result.isError, true);
  assert.match(text, /No API key/);
  assert.match(text, /ODDSFLOOR_API_KEY/);
  assert.match(text, /oddsfloorapi\.com/);
  assert.deepEqual((await s.request("ping")).result, {}, "still answering");
  assert.match(s.stderr, /no ODDSFLOOR_API_KEY set/);
});

test("the library's own ODDSFLOOR_KEY works too", async (t) => {
  const api = await fakeApi(t);
  const s = start(t, { ODDSFLOOR_KEY: KEY, ODDSFLOOR_BASE_URL: api.base });
  const { json } = await s.call("get_key_info", {});
  assert.equal(json.status, "active");
  assert.equal(json.paidThrough, null, "a null outside prices means something, and stays");
});

test("a 401 and a 429 come back as tool errors an assistant can read, and the key is never written anywhere", async (t) => {
  const api = await fakeApi(t);
  const revoked = start(t, { ODDSFLOOR_API_KEY: REVOKED, ODDSFLOOR_BASE_URL: api.base });
  const r401 = await revoked.call("list_books", {});
  assert.equal(r401.result.isError, true);
  assert.match(r401.text, /refused the key \(401\): this key was revoked/);
  assert.match(r401.text, /ODDSFLOOR_API_KEY/);
  await revoked.close();
  assert.ok(!revoked.stdout.includes(REVOKED) && !revoked.stderr.includes(REVOKED), "the key never reaches stdout or stderr");

  const limited = start(t, { ODDSFLOOR_API_KEY: LIMITED, ODDSFLOOR_BASE_URL: api.base });
  const started = Date.now();
  const r429 = await limited.call("list_leagues", {});
  assert.ok(Date.now() - started < 5_000, "a 429 comes back at once, not after the wait");
  assert.equal(r429.result.isError, true);
  assert.match(r429.text, /\(429\)\. Try again in 17 seconds/);
  await limited.close();
  assert.ok(!limited.stdout.includes(LIMITED) && !limited.stderr.includes(LIMITED));
});

test("403, 404 and 409 say what happened and what to do", async (t) => {
  const api = await fakeApi(t);
  const s = start(t, { ODDSFLOOR_API_KEY: KEY, ODDSFLOOR_BASE_URL: api.base });
  const r403 = await s.call("get_scores", { league: "nba" });
  assert.equal(r403.result.isError, true);
  assert.match(r403.text, /isn't on this key \(403\): live scores aren't on this key/);
  const r409 = await s.call("get_event_odds", { event_id: "ev_started" });
  assert.match(r409.text, /has started \(409\).*get_live_odds/);
  const r404 = await s.call("get_line_history", { event_id: "ev_nope" });
  assert.match(r404.text, /Not found \(404\): no such event/);
});

test("bad arguments are tool errors; an unknown tool, an unknown method and a line that isn't JSON are protocol errors", async (t) => {
  const api = await fakeApi(t);
  const s = start(t, { ODDSFLOOR_API_KEY: KEY, ODDSFLOOR_BASE_URL: api.base });
  const before = api.seen.length;
  const missing = await s.call("get_odds", {});
  assert.equal(missing.result.isError, true);
  assert.match(missing.text, /get_odds needs league/);
  const typo = await s.call("get_odds", { league: "nba", market: ["total"] });
  assert.match(typo.text, /doesn't take "market"\. It takes: league, markets/);
  const both = await s.call("get_best_prices", { league: "nba", event_id: "ev_1" });
  assert.match(both.text, /league or event_id, one of the two/);
  const big = await s.call("get_line_history", { event_id: "ev_1", limit: 60000 });
  assert.match(big.text, /limit is 50000 or less/);
  assert.equal(api.seen.length, before, "nothing was sent for a bad argument");

  assert.equal((await s.request("tools/call", { name: "place_bet", arguments: {} })).error.code, -32602);
  assert.equal((await s.request("resources/list")).error.code, -32601);
  s.write("this is not json");
  const parseError = await s.waitFor((m) => m?.error?.code === -32700, "a parse error");
  assert.equal(parseError.id, null);
  assert.deepEqual((await s.request("ping")).result, {}, "still answering");
});

test("a batch is answered as one array", async (t) => {
  const s = start(t);
  s.write([{ jsonrpc: "2.0", id: "a", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: "b", method: "nope" }]);
  const batch = await s.waitFor((m) => Array.isArray(m), "a batch answer");
  assert.deepEqual(batch.map((m) => m.id).sort(), ["a", "b"]);
  assert.equal(batch.find((m) => m.id === "b").error.code, -32601);
});

test("get_odds: the main markets and each book's main line by default, the empty player fields left out", async (t) => {
  const api = await fakeApi(t);
  const s = start(t, { ODDSFLOOR_API_KEY: KEY, ODDSFLOOR_BASE_URL: api.base });
  const { json } = await s.call("get_odds", { league: "nba" });
  const q = api.seen.at(-1).query;
  assert.equal(q.get("league"), "nba");
  assert.equal(q.get("markets"), "moneyline,spread,total");
  assert.equal(q.get("links"), null);
  const spread = json.events[0].markets.find((m) => m.market === "spread");
  assert.ok(spread.books.flatMap((b) => b.prices).every((p) => p.alt === false), "no alternates by default");
  const ml = json.events[0].markets[0].books[0].prices[0];
  assert.deepEqual(Object.keys(ml).sort(), ["alt", "american", "decimal", "outcome", "readAt"]);
  const prop = json.events[0].markets.find((m) => m.market === "points").books;
  assert.equal(prop[0].prices[0].bookPlayer, undefined, "bookPlayer is left out where it's the same as player");
  assert.equal(prop[1].prices[0].bookPlayer, "S. Player", "and kept where the book printed it another way");

  const all = await s.call("get_odds", { league: "nba", markets: "points,spread", alternates: true, links: true, state: "pa" });
  const q2 = api.seen.at(-1).query;
  assert.equal(q2.get("markets"), "points,spread", "a comma string is taken for a list");
  assert.equal(q2.get("links"), "1");
  assert.equal(q2.get("state"), "pa");
  assert.ok(all.json.events[0].markets.find((m) => m.market === "spread").books[0].prices.some((p) => p.alt === true));
});

test("get_best_prices: the highest price per side and line, every book at it, and how many books quote it", async (t) => {
  const api = await fakeApi(t);
  const s = start(t, { ODDSFLOOR_API_KEY: KEY, ODDSFLOOR_BASE_URL: api.base });
  const { json } = await s.call("get_best_prices", { league: "nba" });
  assert.equal(api.seen.at(-1).path, "/v1/feed/odds");
  const lines = json.events[0].lines;
  const find = (market, outcome, line) => lines.find((l) => l.market === market && l.outcome === outcome && l.line === line);
  assert.deepEqual(find("moneyline", "Home Team", undefined), { market: "moneyline", outcome: "Home Team", american: -140, decimal: 1.714, books: ["book_b", "book_c"], quotes: 3 });
  assert.deepEqual(find("moneyline", "Away Team", undefined).books, ["book_a"]);
  // -3.5 is book_a's main line, so book_b's alternate at -3.5 counts there, and it's the better price
  assert.deepEqual(find("spread", "Home Team", -3.5), { market: "spread", outcome: "Home Team", line: -3.5, american: -105, decimal: 1.952, books: ["book_b"], quotes: 2 });
  assert.equal(find("spread", "Home Team", -7.5), undefined, "a line no book posts as its main is left out by default");

  const one = await s.call("get_best_prices", { event_id: "ev_1", markets: ["points"], alternates: true });
  assert.equal(api.seen.at(-1).path, "/v1/feed/odds/ev_1");
  assert.deepEqual(one.json.events[0].lines.find((l) => l.market === "points"), { market: "points", outcome: "Over", player: "Some Player", line: 27.5, american: -105, decimal: 1.952, books: ["book_b"], quotes: 2 });
});

test("bestPrices, on its own: a player is joined across books on playerId, alternates come in when asked", () => {
  const [e] = bestPrices([ODDS_EVENT], { alternates: true });
  assert.ok(e.lines.some((l) => l.line === -8.5), "an alternate-only line, when alternates are on");
  assert.equal(e.lines.filter((l) => l.market === "points").length, 1, "two spellings of one player are one row");
});

test("a big answer is cut to fit, with a note on how much was left out", async (t) => {
  const api = await fakeApi(t);
  const s = start(t, { ODDSFLOOR_API_KEY: KEY, ODDSFLOOR_BASE_URL: api.base, ODDSFLOOR_MCP_MAX_CHARS: "4000" });
  const { text, json } = await s.call("get_live_odds", { league: "big" });
  assert.ok(text.length <= 4000, `${text.length} characters`);
  assert.equal(json.truncated.of, 360);
  assert.ok(json.truncated.kept > 0 && json.truncated.kept < 360);
  assert.equal(json.games.reduce((n, g) => n + g.prices.length, 0), json.truncated.kept);
  assert.match(json.truncated.note, /Narrow it with league, event_id/);
  assert.equal(api.seen.at(-1).query.get("teams"), "1", "live asks for our game's names");

  const one = await s.call("get_live_odds", { event_id: "ev_8" });
  assert.deepEqual(one.json.games.map((g) => g.event), ["ev_8"]);
  assert.equal(one.json.count, 1);
});

test("render, on its own: history keeps the newest; an answer that fits is sent whole", () => {
  const body = { serverNow: 1, prices: Array.from({ length: 100 }, (_, i) => ({ n: i, pad: "x".repeat(40) })) };
  const cut = JSON.parse(render(body, { path: ["prices"], unit: "prices", fromEnd: true, hint: "" }, 2500));
  assert.equal(cut.prices.at(-1).n, 99);
  assert.equal(cut.truncated.kept, cut.prices.length);
  assert.equal(render({ a: 1 }, { path: ["a"], unit: "x", hint: "" }, 2500), '{"a":1}');
  assert.deepEqual(compact({ prices: [{ player: null, line: null, outcome: "X" }], paidThrough: null }), { prices: [{ outcome: "X" }], paidThrough: null });
});

test("every request the tools make is a GET route of openapi.json, with params it names, and every route has a tool", async (t) => {
  const api = await fakeApi(t);
  const s = start(t, { ODDSFLOOR_API_KEY: KEY, ODDSFLOOR_BASE_URL: api.base });
  const calls = [
    ["get_key_info", {}], ["list_books", {}], ["list_leagues", {}], ["list_events", { league: "nba", status: "upcoming" }],
    ["get_odds", { league: "nba", books: ["book_a"], links: true, state: "pa" }],
    ["get_event_odds", { event_id: "ev_1", markets: ["points"], books: ["book_a"], state: "nj" }],
    ["get_best_prices", { league: "nba" }], ["get_best_prices", { event_id: "ev_1" }],
    ["get_live_odds", { league: "nba", markets: ["total"], books: ["book_a"], links: true, state: "pa" }],
    ["get_line_history", { event_id: "ev_1", markets: ["moneyline"], books: ["book_a"], limit: 10 }],
    ["get_exchange_depth", { league: "nba" }], ["get_exchange_depth", { event_id: "ev_1", books: ["book_x"] }],
    ["get_book_uptime", { books: ["book_a"] }], ["get_scores", { league: "nba", event_ids: ["ev_1"] }],
    ["get_injuries", { league: "nba", team: "Home Team" }],
  ];
  for (const [name, args] of calls) await s.call(name, args);
  assert.deepEqual([...new Set(calls.map(([n]) => n))].sort(), [...TOOL_NAMES].sort(), "every tool is called here");

  const routes = Object.keys(OPENAPI.paths).map((p) => ({ p, re: new RegExp(`^${p.replace(/\{[^}]+\}/g, "[^/]+")}$`) }));
  const deref = (x) => (x.$ref ? x.$ref.split("/").slice(1).reduce((o, k) => o[k], OPENAPI) : x);
  const hit = new Set();
  for (const r of api.seen) {
    const route = routes.find((x) => x.re.test(r.path));
    assert.ok(route, `${r.path} isn't a route in openapi.json`);
    assert.equal(r.method, "GET");
    hit.add(route.p);
    const names = OPENAPI.paths[route.p].get.parameters?.map(deref).filter((x) => x.in === "query").map((x) => x.name) ?? [];
    for (const name of r.query.keys()) assert.ok(names.includes(name), `${route.p} doesn't take ${name} in openapi.json`);
  }
  assert.deepEqual([...hit].sort(), Object.keys(OPENAPI.paths).sort(), "every route in openapi.json is reached by a tool");
});

// ---- packaging and copy ----

test("the package's bin runs the server: `npx -y oddsfloor mcp`", () => {
  assert.deepEqual(PKG.bin, { oddsfloor: "dist/cli.js" });
  assert.match(readFileSync(CLI, "utf8"), /^#!\/usr\/bin\/env node\n/);
  const version = spawnSync(process.execPath, [CLI, "--version"], { encoding: "utf8" });
  assert.equal(version.stdout.trim(), PKG.version);
  const unknown = spawnSync(process.execPath, [CLI, "serve"], { encoding: "utf8" });
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, "", "nothing on stdout but protocol messages");
  assert.match(unknown.stderr, /unknown command "serve"[\s\S]*oddsfloor mcp/);
});

test("server.json, for the MCP registry, matches the package: name, version, the command and the key's variable", () => {
  assert.equal(SERVER_JSON.$schema, "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json");
  assert.equal(SERVER_JSON.name, PKG.mcpName, "the registry checks package.json's mcpName against this name");
  assert.match(SERVER_JSON.name, /^io\.github\.OddsFloor\/[a-zA-Z0-9._-]+$/);
  assert.ok(SERVER_JSON.description.length <= 100, "the registry refuses a description over 100 characters");
  assert.equal(SERVER_JSON.version, PKG.version);
  const [p] = SERVER_JSON.packages;
  assert.equal(SERVER_JSON.packages.length, 1);
  assert.deepEqual([p.registryType, p.identifier, p.version, p.transport.type], ["npm", PKG.name, PKG.version, "stdio"]);
  assert.deepEqual(p.packageArguments.map((a) => [a.type, a.value]), [["positional", "mcp"]]);
  assert.deepEqual(p.environmentVariables.map((v) => [v.name, v.isRequired, v.isSecret]), [["ODDSFLOOR_API_KEY", true, true]]);
  assert.equal(SERVER_JSON.repository.url, PKG.repository.url.replace(/^git\+/, "").replace(/\.git$/, ""));
});

// The owner's copy rules for anything a customer reads: no em dash, no buzzwords, nothing that reads as an earnings
// claim, and no sportsbook named in marketing copy. The tool descriptions and the README's MCP section are that copy.
const BANNED = [/\u2014/, /\bseamless/i, /\bleverag/i, /\bunlock/i, /cutting-edge/i, /\bempower/i, /\belevate/i, /game-changer/i, /next-level/i, /revolutionar/i, /\bsynergy/i, /\bdisrupt/i, /no card/i, /guarantee/i, /\bROI\b/, /\bprofit/i, /\bearn/i];
const BOOKS = /\b(draftkings|fanduel|betmgm|caesars|pinnacle|novig|prophetx|kalshi|polymarket|bet365|bovada|betrivers|fanatics|espn ?bet|hard ?rock|circa|bookmaker|betonline|mybookie|fliff|underdog|thescore|betfair|matchbook)\b/i;
function copyProblems(where, text) {
  const out = BANNED.filter((re) => re.test(text)).map((re) => `${where}: ${re}`);
  if (BOOKS.test(text)) out.push(`${where}: names a book (${text.match(BOOKS)[0]})`);
  return out;
}
const section = (md, heading) => {
  const start = md.indexOf(`\n## ${heading}`);
  assert.ok(start >= 0, `no "## ${heading}" section`);
  const end = md.indexOf("\n## ", start + 4);
  return md.slice(start, end < 0 ? undefined : end);
};

test("copy: the tool descriptions and the READMEs' MCP sections follow the copy rules", async (t) => {
  const s = start(t);
  const { result } = await initialize(s);
  const { tools } = (await s.request("tools/list")).result;
  const problems = [...copyProblems("instructions", result.instructions)];
  for (const tool of tools) problems.push(...copyProblems(tool.name, JSON.stringify([tool.title, tool.description, tool.inputSchema])));
  problems.push(...copyProblems("server.json", JSON.stringify(SERVER_JSON)));
  problems.push(...copyProblems("js/README.md", section(readFileSync(new URL("../README.md", import.meta.url), "utf8"), "MCP server")));
  problems.push(...copyProblems("README.md", section(readFileSync(new URL("../../README.md", import.meta.url), "utf8"), "MCP server")));
  assert.deepEqual(problems, []);
  // the check itself can fail
  assert.equal(copyProblems("x", "a seamless way to beat DraftKings \u2014 guaranteed").length, 4);
});
