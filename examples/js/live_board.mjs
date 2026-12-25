// live_board: keep a local copy of one league current with Board, and print a summary line.
//
// Opens one WebSocket subscription (moneyline, spread and total) and hands every
// `snapshot` and `changes` frame to a Board, which keeps the copy the way the docs
// say: a snapshot replaces it, and a changes frame applies `events.removed`, then
// `removed`, then `prices`, then `events.added`. Every 5 seconds it prints how many
// games the copy holds, how many prices moved or came down since the last line, and
// the current price of one moneyline, read back from the copy.
//
//   npm install oddsfloor
//   export ODDSFLOOR_KEY=ofk_your_key_here
//   node live_board.mjs nba        (any league slug; default nfl)
//
// Stop it with Ctrl+C. Keep your key on your server.

import { Board, Client, OddsFloorError } from "oddsfloor";

const MARKETS = ["moneyline", "spread", "total"];
const EVERY_MS = 5000;

const american = (n) => (n > 0 ? `+${n}` : `${n}`);
// "1 game", "2 games"
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The identity of the first moneyline price in a snapshot body (the GET /v1/feed/odds shape).
function lineFromSnapshot(data) {
  for (const event of data.events) {
    for (const market of event.markets) {
      if (market.market !== "moneyline") continue;
      for (const entry of market.books) {
        for (const price of entry.prices) {
          return {
            event: event.id, market: "moneyline", book: entry.book, outcome: price.outcome,
            player: price.player, bookPlayer: price.bookPlayer, line: price.line, alt: price.alt,
          };
        }
      }
    }
  }
  return null;
}

// The identity of the first moneyline price in a changes frame's `prices`.
function lineFromChanges(prices) {
  const p = prices.find((x) => x.market === "moneyline");
  if (!p) return null;
  const { event, market, book, outcome, player, bookPlayer, line, alt } = p;
  return { event, market, book, outcome, player, bookPlayer, line, alt };
}

async function main() {
  const key = process.env.ODDSFLOOR_KEY;
  if (!key) {
    console.log("Set ODDSFLOOR_KEY to your API key first.");
    return 1;
  }
  const league = process.argv[2] ?? "nfl";
  const client = new Client({ apiKey: key });
  const board = new Board();

  let watch = null; // one line we read back from the board on every summary
  let moved = 0;
  let pulled = 0;
  let serverNow = null;

  function summary() {
    if (serverNow === null) return; // no snapshot yet
    const games = [...board.games()];
    let text = `${new Date(serverNow).toTimeString().slice(0, 8)}  ${league}  ${count(games.length, "game")}  ${moved} moved  ${pulled} pulled`;
    if (watch) {
      const held = board.price(watch);
      if (held) {
        text += `  | ${watch.outcome} moneyline at ${watch.book}: ${american(held.american)}`;
      } else {
        text += `  | ${watch.outcome} moneyline at ${watch.book}: gone`;
        watch = null; // take another one from the next changes frame
      }
    }
    console.log(text);
    moved = 0;
    pulled = 0;
  }
  const timer = setInterval(summary, EVERY_MS);

  const subscription = { league, markets: MARKETS }; // the client sends it as a subscribe op
  console.log(`Keeping ${league} ${MARKETS.join(", ")} current. The first snapshot can take a few seconds.`);
  try {
    for await (const frame of client.stream([subscription])) {
      if (frame.type === "error") {
        console.log(`error: ${frame.error}`);
        return 1;
      }
      if (frame.type !== "snapshot" && frame.type !== "changes") continue;

      board.apply(frame);
      serverNow = frame.serverNow;
      if (frame.type === "snapshot") {
        watch = lineFromSnapshot(frame.data);
        summary();
      } else {
        moved += frame.prices.length;
        pulled += frame.removed.length;
        if (!watch) watch = lineFromChanges(frame.prices);
      }
    }
  } catch (err) {
    if (!(err instanceof OddsFloorError)) throw err;
    console.log(`The stream stopped: ${err.message}`);
    return 1;
  } finally {
    clearInterval(timer);
  }
  return 0;
}

process.exitCode = await main();
