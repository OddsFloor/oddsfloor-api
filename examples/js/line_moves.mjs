// line_moves: print every price that moves in one league, as it moves.
//
// Keeps one WebSocket subscription open (moneyline, spread and total) and prints
// each entry of every `changes` frame: `prices` (new, or its number moved) and
// `removed` (a book took the line down). The `snapshot` frame names the games,
// so each line can say which game it's on.
//
//   npm install oddsfloor
//   export ODDSFLOOR_KEY=ofk_your_key_here
//   node line_moves.mjs nba        (any league slug; default nfl)
//
// Stop it with Ctrl+C. Keep your key on your server.

import { Client, OddsFloorError } from "oddsfloor";

const MARKETS = ["moneyline", "spread", "total"];

const clock = (serverNowMs) => new Date(serverNowMs).toTimeString().slice(0, 8);
const signed = (n) => (n > 0 ? `+${n}` : `${n}`); // +175, -225, +6.5
// "1 game", "2 games"
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The side of a price as a person reads it: "Philadelphia 76ers -6.5", "Over 221.5".
function side(p) {
  const name = p.player ? `${p.player} ${p.outcome}` : p.outcome;
  if (p.line === null || p.line === undefined) return name;
  return `${name} ${p.market.startsWith("spread") ? signed(p.line) : p.line}`;
}

async function main() {
  const key = process.env.ODDSFLOOR_KEY;
  if (!key) {
    console.log("Set ODDSFLOOR_KEY to your API key first.");
    return 1;
  }
  const league = process.argv[2] ?? "nfl";
  const client = new Client({ apiKey: key });
  let games = new Map(); // event id -> "Away @ Home"
  const gameName = (id) => games.get(id) ?? id;
  const row = (t, p, price) =>
    `${t}  ${p.book.padEnd(14)} ${price.padStart(6)}  ${p.market.padEnd(10)} ${side(p)}  [${gameName(p.event)}]`;

  const subscription = { league, markets: MARKETS }; // the client sends it as a subscribe op
  console.log(`Watching ${league} ${MARKETS.join(", ")}. The first snapshot can take a few seconds.`);
  try {
    for await (const frame of client.stream([subscription])) {
      if (frame.type === "subscribed") {
        console.log(`subscribed: ${frame.sub}`);
      } else if (frame.type === "error") {
        console.log(`error: ${frame.error}`);
        return 1;
      } else if (frame.type === "snapshot") {
        // The same body as GET /v1/feed/odds?league=. A second one for the same sub
        // replaces everything, so start the game names over.
        games = new Map(frame.data.events.map((ev) => [ev.id, `${ev.away} @ ${ev.home}`]));
        console.log(`${clock(frame.serverNow)}  snapshot: ${count(games.size, "game")}`);
      } else if (frame.type === "changes") {
        const t = clock(frame.serverNow);
        // `events` is only there when a game came or went. Names are taken in first here
        // so the prices below can say which game they're on; a local copy of the prices
        // themselves follows the docs' order (see live_board.mjs).
        const cameAndWent = frame.events ?? {};
        for (const id of cameAndWent.removed ?? []) {
          console.log(`${t}  game off the board: ${gameName(id)}`);
          games.delete(id);
        }
        for (const ev of cameAndWent.added ?? []) {
          const verb = games.has(ev.id) ? "updated" : "on the board";
          games.set(ev.id, `${ev.away} @ ${ev.home}`);
          console.log(`${t}  game ${verb}: ${games.get(ev.id)}`);
        }
        for (const p of frame.removed) console.log(row(t, p, "pulled"));
        for (const p of frame.prices) console.log(row(t, p, signed(p.american)));
      }
    }
  } catch (err) {
    if (!(err instanceof OddsFloorError)) throw err;
    console.log(`The stream stopped: ${err.message}`);
    return 1;
  }
  return 0;
}

process.exitCode = await main();
