// Stream tests against a WebSocket server on this machine (127.0.0.1). No network.

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { Board, Client, OddsFloorError } from "../dist/index.js";
import { timing } from "../dist/stream.js";

const KEY = "ofk_test_not_a_real_key";
timing.firstBackoff = 5; // reconnects within milliseconds, not half a second
// A broken reconnect would leave a test waiting on a frame that never comes: fail it instead.
const LIMIT = { timeout: 10_000 };

// A stand-in for the API's socket. `refuse(n)` can answer connect number n over HTTP instead of upgrading.
// `onSocket(ws, n)` runs for each socket that opens; it sees the subscribe messages on `ws.received`.
async function startServer(t, { onSocket = () => {}, refuse = () => null } = {}) {
  const sockets = [];
  const upgrades = [];
  const wss = new WebSocketServer({ noServer: true });
  const http = createServer();
  http.on("upgrade", (req, socket, head) => {
    upgrades.push({ url: req.url, headers: req.headers });
    const refusal = refuse(upgrades.length);
    if (refusal) {
      const body = JSON.stringify(refusal.body ?? {});
      const location = refusal.location ? `location: ${refusal.location}\r\n` : "";
      socket.end(`HTTP/1.1 ${refusal.status} Refused\r\ncontent-type: application/json\r\n${location}content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.received = [];
      ws.closedWith = new Promise((resolve) => ws.on("close", (code) => resolve(code)));
      ws.on("message", (data) => ws.received.push(data.toString()));
      sockets.push(ws);
      onSocket(ws, sockets.length);
    });
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    http.close();
  });
  const client = new Client({ apiKey: KEY, baseUrl: `http://127.0.0.1:${http.address().port}`, timeoutMs: 5000 });
  return { client, sockets, upgrades, port: http.address().port };
}

const send = (ws, frame) => ws.send(JSON.stringify(frame));
const hello = { type: "hello", serverNow: 1796101800000, key: { id: "k_3f9a1c2e", name: "Your app", last4: "Xy7Q" } };
const waitFor = async (check, ms = 3000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test("signs in with the x-api-key header and sends each subscribe exactly as the docs write it", LIMIT, async (t) => {
  const { client, sockets, upgrades } = await startServer(t, { onSocket: (ws) => send(ws, hello) });
  const stream = client.stream([
    { league: "nba", markets: ["moneyline", "spread", "total"], books: ["draftkings", "fanduel"] },
    { channel: "live", league: "nba" },
    { channel: "depth", league: ["nhl", "ncaab"], markets: "moneyline" },
    { league: "nba", stamps: true },
  ]);
  const first = await stream.next();
  assert.deepEqual(first.value, hello);
  assert.equal(upgrades[0].url, "/v1/feed/ws");
  assert.equal(upgrades[0].headers["x-api-key"], KEY);
  await waitFor(() => sockets[0].received.length === 4);
  // The docs' own subscribe examples, byte for byte. No `auth` message: the header signed in.
  assert.deepEqual(sockets[0].received, [
    '{"op":"subscribe","league":"nba","markets":["moneyline","spread","total"],"books":["draftkings","fanduel"]}',
    '{"op":"subscribe","channel":"live","league":"nba"}',
    '{"op":"subscribe","channel":"depth","league":"nhl,ncaab","markets":"moneyline"}',
    '{"op":"subscribe","league":"nba","stamps":true}',
  ]);
  stream.close();
});

test("every frame is yielded in order, untouched", LIMIT, async (t) => {
  const frames = [
    hello,
    { type: "subscribed", sub: "odds|nba|moneyline,spread,total|*" },
    { type: "snapshot", sub: "odds|nba|moneyline,spread,total|*", serverNow: 1, data: { serverNow: 1, count: 0, events: [] } },
    { type: "changes", sub: "odds|nba|moneyline,spread,total|*", serverNow: 2, prices: [], removed: [], somethingNew: true },
    { type: "pong", serverNow: 3 },
    { type: "error", error: "a part of the feed that isn't on your key" },
  ];
  const { client } = await startServer(t, { onSocket: (ws) => frames.forEach((frame) => send(ws, frame)) });
  const seen = [];
  for await (const frame of client.stream({ league: "nba", markets: ["total", "moneyline", "spread"] })) {
    seen.push(frame);
    if (seen.length === frames.length) break;
  }
  assert.deepEqual(seen, frames);
});

for (const code of [1001, 1012]) {
  test(`close ${code}: reconnects and subscribes again`, LIMIT, async (t) => {
    const { client, sockets } = await startServer(t, {
      onSocket: (ws, n) => {
        send(ws, { ...hello, serverNow: n });
        if (n === 1) setTimeout(() => ws.close(code, code === 1012 ? "this key's plan changed, reconnect" : ""), 20);
      },
    });
    const stream = client.stream([{ league: "nba" }, { channel: "live" }]);
    assert.equal((await stream.next()).value.serverNow, 1);
    assert.equal((await stream.next()).value.serverNow, 2, "the hello of the second socket");
    await waitFor(() => sockets[1]?.received.length === 2);
    assert.deepEqual(sockets[1].received, sockets[0].received, "the same subscribes, again");
    stream.close();
  });
}

test("a dropped connection (1006) reconnects", LIMIT, async (t) => {
  const { client, sockets } = await startServer(t, {
    onSocket: (ws, n) => {
      send(ws, { ...hello, serverNow: n });
      if (n === 1) setTimeout(() => ws.terminate(), 20);
    },
  });
  const stream = client.stream({ league: "nba" });
  await stream.next();
  assert.equal((await stream.next()).value.serverNow, 2);
  assert.equal(sockets.length, 2);
  stream.close();
});

test("a connection gone silent (no ping, no frame) is dropped and reopened", LIMIT, async (t) => {
  const saved = timing.silence;
  timing.silence = 150;
  t.after(() => {
    timing.silence = saved;
  });
  // The server says hello, then nothing at all: no frames and no pings.
  const { client, sockets } = await startServer(t, { onSocket: (ws, n) => send(ws, { ...hello, serverNow: n }) });
  const stream = client.stream({ league: "nba" });
  await stream.next();
  assert.equal((await stream.next()).value.serverNow, 2);
  assert.equal(sockets.length, 2);
  assert.equal(await sockets[0].closedWith, 1006);
  stream.close();
});

test("pings keep a quiet connection open", LIMIT, async (t) => {
  const saved = timing.silence;
  timing.silence = 150;
  t.after(() => {
    timing.silence = saved;
  });
  const { client, sockets } = await startServer(t, {
    onSocket: (ws) => {
      send(ws, hello);
      const timer = setInterval(() => ws.ping(), 50);
      ws.on("close", () => clearInterval(timer));
    },
  });
  const stream = client.stream({ league: "nba" });
  await stream.next();
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(sockets.length, 1, "no reconnect while pings arrive");
  stream.close();
});

for (const [code, reason, expected] of [
  [4401, "this key was revoked", "this key was revoked"],
  [4429, "", /too many sockets on this key/],
  [4408, "", /too far behind/],
  [4400, "something new", "something new"],
  [1008, "", /policy/],
  [1008, "not allowed", "not allowed"],
  [1009, "", /a frame was too big/],
  [1009, "message too big", /a frame was too big .*: message too big/],
]) {
  test(`close ${code}: frames before it come first, then an OddsFloorError, and no reconnect`, LIMIT, async (t) => {
    const { client, sockets } = await startServer(t, {
      onSocket: (ws) => {
        send(ws, hello);
        setTimeout(() => ws.close(code, reason), 20);
      },
    });
    const stream = client.stream({ league: "nba" });
    assert.deepEqual((await stream.next()).value, hello);
    const error = await stream.next().catch((e) => e);
    assert.ok(error instanceof OddsFloorError, String(error));
    // The close code has a field of its own; `status` is for HTTP answers only.
    assert.equal(error.closeCode, code);
    assert.equal(error.status, undefined);
    if (typeof expected === "string") assert.equal(error.message, expected);
    else assert.match(error.message, expected);
    assert.deepEqual(await stream.next(), { value: undefined, done: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(sockets.length, 1);
  });
}

test("HTTP 401 on connect: an OddsFloorError with the API's sentence, no reconnect", LIMIT, async (t) => {
  const { client, upgrades } = await startServer(t, { refuse: () => ({ status: 401, body: { error: "no such key" } }) });
  const error = await client.stream({ league: "nba" }).next().catch((e) => e);
  assert.ok(error instanceof OddsFloorError);
  assert.equal(error.status, 401);
  assert.equal(error.message, "no such key");
  assert.equal(error.body, '{"error":"no such key"}');
  assert.equal(error.closeCode, undefined);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(upgrades.length, 1);
});

test("a redirect on the connect is refused, never followed: the other host gets nothing", LIMIT, async (t) => {
  const other = await startServer(t, { onSocket: (ws) => send(ws, hello) });
  const elsewhere = `ws://127.0.0.1:${other.port}/v1/feed/ws`;
  const { client, upgrades } = await startServer(t, { refuse: () => ({ status: 302, location: elsewhere }) });
  const error = await client.stream({ league: "nba" }).next().catch((e) => e);
  assert.ok(error instanceof OddsFloorError, String(error));
  assert.equal(error.status, 302);
  assert.equal(error.closeCode, undefined);
  assert.ok(error.message.includes(elsewhere), error.message);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(upgrades.length, 1, "asked once, not again");
  assert.equal(other.upgrades.length, 0, "the key never reached the other host");
});

test("a frame that isn't JSON ends the loop with an OddsFloorError, after the frames before it", LIMIT, async (t) => {
  const { client, sockets } = await startServer(t, {
    onSocket: (ws) => {
      send(ws, hello);
      ws.send("not json");
      send(ws, { type: "pong", serverNow: 2 });
    },
  });
  const stream = client.stream({ league: "nba" });
  assert.deepEqual((await stream.next()).value, hello);
  const error = await stream.next().catch((e) => e);
  assert.ok(error instanceof OddsFloorError, String(error && JSON.stringify(error)));
  assert.match(error.message, /isn't JSON. It starts "not json"/);
  assert.equal(error.closeCode, undefined);
  assert.equal(error.status, undefined);
  assert.deepEqual(await stream.next(), { value: undefined, done: true });
  assert.equal(await sockets[0].closedWith, 1000, "the socket is closed");
  assert.equal(sockets.length, 1, "and not opened again");
});

test("a frame over ws's default 100 MiB cap is taken whole", { timeout: 60_000 }, async (t) => {
  const pad = "x".repeat(101 * 1024 * 1024);
  const { client, sockets } = await startServer(t, {
    // A second connection would mean the big frame closed the first one (1009).
    onSocket: (ws, n) => (n === 1 ? ws.send(`{"type":"snapshot","sub":"odds|nba,ncaab,nfl,nhl|*|*","serverNow":1,"data":{"events":[],"pad":"${pad}"}}`) : send(ws, hello)),
  });
  const stream = client.stream({ league: "nba,ncaab,nfl,nhl" });
  const first = await stream.next();
  assert.equal(first.value.type, "snapshot");
  assert.equal(first.value.data.pad.length, pad.length);
  assert.equal(sockets.length, 1);
  stream.close();
});

// Reconnect timing, measured on the server side: when each connection opened, and when it closed.
async function flappingServer(t, { holdOpen = () => 0 } = {}) {
  const opened = [];
  const closed = [];
  const server = await startServer(t, {
    onSocket: (ws, n) => {
      opened.push(Date.now());
      ws.on("close", () => closed.push(Date.now()));
      send(ws, { ...hello, serverNow: n });
      send(ws, { type: "subscribed", sub: "odds|nba|*|*" });
      send(ws, { type: "snapshot", sub: "odds|nba|*|*", serverNow: n, data: { serverNow: n, count: 0, events: [] } });
      setTimeout(() => ws.close(1001, "restart"), holdOpen(n));
    },
  });
  return { ...server, opened, closed };
}

function withTiming(t, values) {
  const saved = { ...timing };
  Object.assign(timing, values);
  t.after(() => Object.assign(timing, saved));
}

test("reconnects back off, doubling, even when each connection said hello and sent a snapshot", LIMIT, async (t) => {
  // random() at its top, so each wait is the ceiling: 20, 40, 80, 160, 320 ms.
  withTiming(t, { firstBackoff: 20, maxBackoff: 10_000, random: () => 1 });
  const { client, opened } = await flappingServer(t);
  const stream = client.stream({ league: "nba" });
  t.after(() => stream.close()); // a failed check would otherwise leave it reconnecting
  const reading = (async () => { try { for await (const _ of stream); } catch {} })();
  await waitFor(() => opened.length >= 6, 5000);
  stream.close();
  await reading;
  const gaps = opened.slice(1, 6).map((at, i) => at - opened[i]);
  gaps.forEach((gap, i) => assert.ok(gap >= 20 * 2 ** i * 0.8, `wait ${i + 1} was ${gap} ms, expected about ${20 * 2 ** i}: ${gaps}`));
});

test("the wait never goes above maxBackoff", LIMIT, async (t) => {
  // Ceilings 40, 80, 160, 320 uncapped; with maxBackoff 60 they're 40, 60, 60, 60.
  withTiming(t, { firstBackoff: 40, maxBackoff: 60, random: () => 1 });
  const { client, opened } = await flappingServer(t);
  const stream = client.stream({ league: "nba" });
  t.after(() => stream.close()); // a failed check would otherwise leave it reconnecting
  const reading = (async () => { try { for await (const _ of stream); } catch {} })();
  await waitFor(() => opened.length >= 5, 5000);
  stream.close();
  await reading;
  const gaps = opened.slice(1, 5).map((at, i) => at - opened[i]);
  assert.ok(gaps.slice(1).every((gap) => gap >= 48 && gap < 150), `waits ${gaps}, expected 40, 60, 60, 60`);
});

test("full jitter: each wait is random() times its ceiling, nothing added", LIMIT, async (t) => {
  // Ceilings 500, 1000, 2000; at random() = 0.25 the waits are 125, 250 and 500 ms. (Equal jitter would be
  // 312 and up; a fixed jitter on top of no backoff would stay under its jitter.)
  withTiming(t, { firstBackoff: 500, maxBackoff: 30_000, random: () => 0.25 });
  const { client, opened } = await flappingServer(t);
  const stream = client.stream({ league: "nba" });
  t.after(() => stream.close()); // a failed check would otherwise leave it reconnecting
  const reading = (async () => { try { for await (const _ of stream); } catch {} })();
  await waitFor(() => opened.length >= 4, 5000);
  stream.close();
  await reading;
  const gaps = opened.slice(1, 4).map((at, i) => at - opened[i]);
  const within = (gap, low, high) => gap >= low && gap < high;
  assert.ok(within(gaps[0], 100, 250) && within(gaps[1], 200, 400) && within(gaps[2], 400, 700), `waits ${gaps}, expected 125, 250, 500`);
});

test("the backoff starts over only after a connection stayed up `stable` ms", LIMIT, async (t) => {
  withTiming(t, { firstBackoff: 300, maxBackoff: 10_000, random: () => 1, stable: 300 });
  // Connections 1 to 3 drop at once, each after its hello and snapshot: waits of 300, 600 and 1200 follow.
  // Connection 4 stays up 400 ms, past `stable`, so the wait after it is the first one again: 300, not 2400.
  const { client, opened, closed } = await flappingServer(t, { holdOpen: (n) => (n === 4 ? 400 : 0) });
  const stream = client.stream({ league: "nba" });
  t.after(() => stream.close()); // a failed check would otherwise leave it reconnecting
  const reading = (async () => { try { for await (const _ of stream); } catch {} })();
  await waitFor(() => opened.length >= 5, 8000);
  stream.close();
  await reading;
  const gaps = opened.slice(1, 4).map((at, i) => at - opened[i]);
  assert.ok(gaps[0] >= 240 && gaps[1] >= 480 && gaps[2] >= 960, `short connections, hello and snapshot included, don't reset it: waits ${gaps}`);
  const after4 = opened[4] - closed[3];
  assert.ok(after4 >= 240 && after4 < 600, `after the long connection the wait was ${after4} ms, expected 300`);
});

test("HTTP 503 on connect: tries again", LIMIT, async (t) => {
  // "A connect when we're full gets HTTP `503`: try again."
  const { client, upgrades } = await startServer(t, {
    refuse: (n) => (n === 1 ? { status: 503, body: { error: "full" } } : null),
    onSocket: (ws) => send(ws, hello),
  });
  const stream = client.stream({ league: "nba" });
  assert.deepEqual((await stream.next()).value, hello);
  assert.equal(upgrades.length, 2);
  stream.close();
});

test("close() ends the loop and closes the socket with 1000; so does leaving the loop", LIMIT, async (t) => {
  const { client, sockets } = await startServer(t, { onSocket: (ws) => send(ws, hello) });
  const stream = client.stream({ league: "nba" });
  await stream.next();
  const pending = stream.next();
  stream.close();
  assert.deepEqual(await pending, { value: undefined, done: true });
  assert.equal(await sockets[0].closedWith, 1000);

  for await (const frame of client.stream({ league: "nba" })) {
    assert.equal(frame.type, "hello");
    break;
  }
  assert.equal(await sockets[1].closedWith, 1000);
});

test("subscriptions: 1 to 20, fields the docs name", LIMIT, () => {
  const client = new Client({ apiKey: KEY });
  assert.throws(() => client.stream([]), /at least one subscription/);
  const many = Array.from({ length: 21 }, (_, i) => ({ league: `l${i}` }));
  assert.throws(() => client.stream(many), /up to 20 subscriptions/);
  assert.throws(() => client.stream({ league: "nba", market: "moneyline" }), /doesn't take "market"/);
  assert.doesNotThrow(() => client.stream(many.slice(0, 20)).close());
});

test("a subscription's op can only be subscribe: an unsubscribe is refused, not sent as a subscribe", () => {
  const client = new Client({ apiKey: KEY });
  assert.throws(() => client.stream({ op: "unsubscribe", league: "nba" }), { name: "TypeError", message: /op "unsubscribe".*subscribes only/ });
  assert.throws(() => client.stream({ op: "ping" }), /op "ping"/);
  assert.doesNotThrow(() => client.stream({ op: "subscribe", league: "nba" }).close());
  assert.throws(() => client.stream({ league: "nba", extra: { op: "unsubscribe" } }), /op can't go in extra/);
});

test("list fields are trimmed; extra fields go into the op as given", LIMIT, async (t) => {
  const { client, sockets } = await startServer(t, { onSocket: (ws) => send(ws, hello) });
  const stream = client.stream([
    { league: [" nba", "nhl "], markets: ["moneyline ", " spread"], books: "draftkings, fanduel" },
    { leagues: [" nba "], channel: "live", stamps: true },
    { league: "nba", extra: { newField: true, depthLevels: 3 } },
  ]);
  await stream.next();
  await waitFor(() => sockets[0].received.length === 3);
  assert.deepEqual(sockets[0].received, [
    '{"op":"subscribe","league":"nba,nhl","markets":["moneyline","spread"],"books":"draftkings,fanduel"}',
    '{"op":"subscribe","leagues":["nba"],"channel":"live","stamps":true}',
    '{"op":"subscribe","league":"nba","newField":true,"depthLevels":3}',
  ]);
  stream.close();
  assert.throws(() => client.stream({ league: "nba", markets: [" "] }), /markets is empty/);
  assert.throws(() => client.stream({ league: "nba", extra: { markets: "moneyline" } }), /markets can't go in extra/);
  assert.throws(() => client.stream({ league: "nba", extra: ["x"] }), /extra is an object/);
});

test("a slow reader gets every frame, in order (the socket pauses and resumes)", LIMIT, async (t) => {
  // Counts the client socket's pauses and resumes, to show this test reaches them.
  const calls = { pause: 0, resume: 0 };
  const { pause, resume } = WebSocket.prototype;
  WebSocket.prototype.pause = function (...args) { calls.pause += 1; return pause.apply(this, args); };
  WebSocket.prototype.resume = function (...args) { calls.resume += 1; return resume.apply(this, args); };
  t.after(() => Object.assign(WebSocket.prototype, { pause, resume }));
  const count = 300;
  const { client } = await startServer(t, {
    onSocket: (ws) => {
      for (let i = 0; i < count; i++) send(ws, { type: "changes", sub: "odds|nba|*|*", serverNow: i, prices: [], removed: [] });
    },
  });
  const stream = client.stream({ league: "nba" });
  const first = await stream.next();
  await new Promise((resolve) => setTimeout(resolve, 200)); // let the frames pile up
  const seen = [first.value.serverNow];
  while (seen.length < count) seen.push((await stream.next()).value.serverNow);
  assert.deepEqual(seen, Array.from({ length: count }, (_, i) => i));
  assert.ok(calls.pause >= 1 && calls.resume >= 1, `paused ${calls.pause} times, resumed ${calls.resume}`);
  stream.close();
});

test("a Board kept current from the stream", LIMIT, async (t) => {
  const sub = "odds|nba|moneyline|*";
  const event = { id: "ev_rJFfJLTKdTwq61rm", league: "nba", sport: "basketball", start: "2026-12-02T00:10:00.000Z", home: "Philadelphia 76ers", away: "Memphis Grizzlies", status: "upcoming" };
  const price = { outcome: "Philadelphia 76ers", player: null, bookPlayer: null, playerId: null, line: null, alt: false, american: -225, decimal: 1.444, readAt: "2026-12-01T04:33:52.713Z" };
  const { client } = await startServer(t, {
    onSocket: (ws) => {
      send(ws, hello);
      send(ws, { type: "subscribed", sub });
      send(ws, { type: "snapshot", sub, serverNow: 1, data: { serverNow: 1, count: 1, events: [{ ...event, markets: [{ market: "moneyline", books: [{ book: "draftkings", prices: [price] }] }] }] } });
      send(ws, { type: "changes", sub, serverNow: 2, prices: [{ event: event.id, market: "moneyline", book: "draftkings", ...price, american: -230, decimal: 1.435 }], removed: [] });
    },
  });
  const board = new Board(sub);
  let applied = 0;
  for await (const frame of client.stream({ league: "nba", markets: ["moneyline"] })) {
    if (board.apply(frame)) applied += 1;
    if (applied === 2) break;
  }
  assert.equal(board.price({ event: event.id, market: "moneyline", book: "draftkings", outcome: "Philadelphia 76ers", alt: false }).american, -230);
});
