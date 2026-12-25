// One smoke test against the real API. It runs only when ODDSFLOOR_KEY is set, and skips otherwise.
// It reads the key from the environment and never prints it.

import test from "node:test";
import assert from "node:assert/strict";
import { Client, OddsFloorError } from "../dist/index.js";

const skip = process.env.ODDSFLOOR_KEY ? false : "set ODDSFLOOR_KEY to run it against the real API";

test("live: me(), leagues(), and one league's moneylines", { skip, timeout: 60_000 }, async () => {
  const client = new Client();

  const me = await client.me();
  assert.equal(typeof me.serverNow, "number");
  assert.equal(typeof me.key?.last4, "string");
  assert.equal(typeof me.limits?.perMin, "number");

  const { leagues } = await client.leagues();
  assert.ok(Array.isArray(leagues));
  // The first league with upcoming games that this key covers. A league that isn't on the key answers 403.
  for (const { league } of leagues.filter((entry) => entry.upcoming > 0)) {
    let odds;
    try {
      odds = await client.odds(league, { markets: "moneyline" });
    } catch (error) {
      if (error instanceof OddsFloorError && error.status === 403) continue;
      throw error;
    }
    assert.equal(typeof odds.serverNow, "number");
    assert.ok(Array.isArray(odds.events));
    for (const event of odds.events) {
      for (const market of event.markets) assert.equal(market.market, "moneyline");
    }
    return;
  }
});
