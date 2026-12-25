// injuries_props: injury reports joined to player prop prices on playerId.
//
// GET /v1/feed/injuries, then GET /v1/feed/odds for a few prop markets in the same
// league, joined on `playerId`. The docs say an injury's `playerId` is the same `pl_`
// id the odds routes carry. Only `pl_` ids are joined: a `pn_` id holds for one game
// only. For each injured player with props up, it prints the report and, per market
// and main line, how many books quote it and the range of Over and Under prices.
//
// Injuries are an add-on. A key without it gets a 403, and this prints the API's own
// message. A key without player props gets no prop prices, so the join comes out empty.
//
//   npm install oddsfloor
//   export ODDSFLOOR_KEY=ofk_your_key_here
//   node injuries_props.mjs nba        (nba, nfl or nhl; default nba)
//
// Keep your key on your server.

import { Client, OddsFloorError } from "oddsfloor";

// A few prop markets per league, by the names in the docs. Asking for a few markets
// keeps the answer small: a whole league with every market is tens of MB.
const PROPS = {
  nba: ["points", "rebounds", "assists"],
  nfl: ["passing_yards", "rushing_yards", "receiving_yards", "receiving_receptions"],
  nhl: ["points", "goals", "shots_onGoal"],
};

const american = (n) => (n > 0 ? `+${n}` : `${n}`);
// "1 game", "2 games"
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// Like "-125 to -105", from { decimal, american, book } quotes, shortest price first.
function priceRange(quotes) {
  const sorted = [...quotes].sort((a, b) => a.decimal - b.decimal);
  const low = american(sorted[0].american);
  const high = american(sorted[sorted.length - 1].american);
  return low === high ? low : `${low} to ${high}`;
}

async function main() {
  const key = process.env.ODDSFLOOR_KEY;
  if (!key) {
    console.log("Set ODDSFLOOR_KEY to your API key first.");
    return 1;
  }
  const league = process.argv[2] ?? "nba";
  if (!PROPS[league]) {
    console.log(`Choose one of: ${Object.keys(PROPS).join(", ")}`);
    return 1;
  }
  const client = new Client({ apiKey: key });

  let reports;
  try {
    reports = await client.injuries({ league });
  } catch (err) {
    if (!(err instanceof OddsFloorError)) throw err;
    if (err.status === 403) console.log(`This key doesn't include injuries, an add-on. The API said: ${err.message}`);
    else console.log(`${err.status ? `The API answered ${err.status}: ` : ""}${err.message}`);
    return 1;
  }

  const injured = new Map(reports.injuries.filter((r) => r.playerId?.startsWith("pl_")).map((r) => [r.playerId, r]));
  if (injured.size === 0) {
    console.log(`No ${league} injury reports with a roster id right now.`);
    return 0;
  }

  let data;
  try {
    data = await client.odds(league, { markets: PROPS[league] });
  } catch (err) {
    if (!(err instanceof OddsFloorError)) throw err;
    console.log(`${err.status ? `The API answered ${err.status}: ` : ""}${err.message}`);
    return 1;
  }

  // playerId -> { games: Set("Away @ Home"), lines: Map("market|line" -> { market, line, sides: Map(outcome -> quotes) }) }
  const found = new Map();
  for (const event of data.events) {
    const game = `${event.away} @ ${event.home}`;
    for (const market of event.markets) {
      for (const entry of market.books) {
        for (const p of entry.prices) {
          if (!injured.has(p.playerId) || p.alt) continue; // not an injured player, or not the book's main line
          if (!found.has(p.playerId)) found.set(p.playerId, { games: new Set(), lines: new Map() });
          const player = found.get(p.playerId);
          player.games.add(game);
          const lineKey = `${market.market}|${p.line}`;
          if (!player.lines.has(lineKey)) player.lines.set(lineKey, { market: market.market, line: p.line, sides: new Map() });
          const sides = player.lines.get(lineKey).sides;
          if (!sides.has(p.outcome)) sides.set(p.outcome, []);
          sides.get(p.outcome).push({ decimal: p.decimal, american: p.american, book: entry.book });
        }
      }
    }
  }

  console.log(`${league}: ${count(injured.size, "injury report")}, ${found.size} of those players with prop prices up (${PROPS[league].join(", ")})\n`);
  if (found.size === 0) {
    console.log("No prop prices matched an injured player. A key without player props gets none.");
    return 0;
  }

  const byName = [...found.keys()].sort((a, b) => injured.get(a).player.localeCompare(injured.get(b).player));
  for (const id of byName) {
    const r = injured.get(id);
    const player = found.get(id);
    const what = r.injury?.type ? `, ${r.injury.type}` : "";
    const back = r.returnDate ? `, return ${r.returnDate}` : "";
    console.log(`${r.player} (${r.team}): ${r.statusText || r.status}${what}${back}`);
    for (const game of [...player.games].sort()) console.log(`  ${game}`);
    const lines = [...player.lines.values()].sort((a, b) => a.market.localeCompare(b.market) || (a.line ?? 0) - (b.line ?? 0));
    for (const { market, line, sides } of lines) {
      const books = new Set([...sides.values()].flat().map((q) => q.book));
      const parts = [...sides.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([outcome, quotes]) => `${outcome} ${priceRange(quotes)}`)
        .join("   ");
      console.log(`  ${market}${line === null ? "" : ` ${line}`}  ${count(books.size, "book")}   ${parts}`);
    }
    console.log();
  }

  const left = injured.size - found.size;
  if (left > 0) console.log(`${left} more injured ${left === 1 ? "player has" : "players have"} no prices in these markets right now.`);
  return 0;
}

process.exitCode = await main();
