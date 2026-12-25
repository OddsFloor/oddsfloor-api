// best_price: the best price for each side of every NFL moneyline, across every book on your key.
//
// One REST call, GET /v1/feed/odds?league=nfl&markets=moneyline, then a small table:
// for each game and side, the highest price any book has up, which books have it,
// and how many books quote that side at all.
//
//   npm install oddsfloor
//   export ODDSFLOOR_KEY=ofk_your_key_here
//   node best_price.mjs
//
// Keep your key on your server. This reads it from the environment, never from the code.

import { Client, OddsFloorError } from "oddsfloor";

const american = (n) => (n > 0 ? `+${n}` : `${n}`);
// "1 game", "2 games"
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// "2026-12-02T00:10:00.000Z" -> "12-01 19:10" in this machine's time zone
function localTime(iso) {
  const d = new Date(iso);
  const two = (n) => String(n).padStart(2, "0");
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

// Map of outcome -> { best: price, books: [books at that price], quotes: n } for one game.
function bestBySide(event) {
  const sides = new Map();
  for (const market of event.markets) {
    if (market.market !== "moneyline") continue;
    for (const entry of market.books) {
      for (const price of entry.prices) {
        if (!sides.has(price.outcome)) sides.set(price.outcome, { best: null, books: [], quotes: 0 });
        const side = sides.get(price.outcome);
        side.quotes += 1;
        if (side.best === null || price.decimal > side.best.decimal) {
          side.best = price;
          side.books = [entry.book];
        } else if (price.decimal === side.best.decimal) {
          side.books.push(entry.book);
        }
      }
    }
  }
  return sides;
}

function bookList(books, show = 3) {
  const sorted = [...books].sort();
  const more = sorted.length > show ? ` +${sorted.length - show} more` : "";
  return sorted.slice(0, show).join(", ") + more;
}

async function main() {
  const key = process.env.ODDSFLOOR_KEY;
  if (!key) {
    console.log("Set ODDSFLOOR_KEY to your API key first.");
    return 1;
  }
  const client = new Client({ apiKey: key });

  let data;
  try {
    data = await client.odds("nfl", { markets: ["moneyline"] });
  } catch (err) {
    if (!(err instanceof OddsFloorError)) throw err;
    console.log(`${err.status ? `The API answered ${err.status}: ` : ""}${err.message}`);
    return 1;
  }

  const events = [...data.events].sort((a, b) => a.start.localeCompare(b.start));
  if (events.length === 0) {
    console.log("No upcoming NFL games on the board right now.");
    return 0;
  }

  const rows = [];
  for (const event of events) {
    let game = `${event.away} @ ${event.home}`;
    if (event.lastGood) game += " (last good copy)";
    let start = localTime(event.start);
    for (const [outcome, side] of bestBySide(event)) {
      rows.push([game, start, outcome, american(side.best.american), bookList(side.books), String(side.quotes)]);
      game = start = ""; // print the game once, on its first side
    }
  }

  const header = ["Game", "Start", "Side", "Best", "At", "Books"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  console.log(`NFL moneyline, ${count(events.length, "game")}`);
  console.log(line(header));
  console.log(line(widths.map((w) => "-".repeat(w))));
  for (const r of rows) console.log(line(r));

  if (data.unavailable?.length) {
    console.log(`\n${count(data.unavailable.length, "game")} couldn't be read just now and ${data.unavailable.length === 1 ? "isn't" : "aren't"} shown. Ask again.`);
  }
  return 0;
}

process.exitCode = await main();
