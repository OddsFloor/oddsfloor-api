# oddsfloor

The official JavaScript and TypeScript client for the [OddsFloor odds API](https://oddsfloorapi.com/): sportsbook
prices over REST, prices pushed over a WebSocket, and a local board kept current from them.

Node 20 or newer (Node 18 is past its end of life). ESM, with TypeScript types. `require("oddsfloor")` works too on
Node 20.19+ and 22.12+, which load ES modules with `require()`.

```bash
npm install oddsfloor
```

## Quickstart

```js
import { Client } from "oddsfloor";
const client = new Client(); // reads ODDSFLOOR_KEY, or pass { apiKey }
const { events } = await client.odds("nba", { markets: ["moneyline", "spread", "total"] });
```

Keep your key server-side. Don't put it in a web page or a public repo.

`new Client({ apiKey, baseUrl, timeoutMs, retryOn429 })`:

- `baseUrl` defaults to `https://api.oddsfloor.com`. A redirect is never followed, so your key never goes to
  another address: a 3xx throws, naming where it pointed.
- `timeoutMs` (default 30000) is how long a request may go with no bytes arriving, waiting for the answer to start
  or between pieces of its body. A big league that keeps arriving isn't cut off.
- `retryOn429` (default `true`): see Errors.

Every method returns the API's own JSON, untouched, so a field the API adds reaches you without a new release.
Requests ask for gzip, and the body comes back decoded. Each request sends `user-agent: oddsfloor-js/<version>`.

## Methods

| Method | Route | Params |
|---|---|---|
| `me()` | `GET /v1/feed/me` | |
| `books()` | `GET /v1/feed/books` | |
| `leagues()` | `GET /v1/feed/leagues` | |
| `events({ ... })` | `GET /v1/feed/events` | `league`, `status` |
| `odds(league, { ... })` | `GET /v1/feed/odds?league=` | `markets`, `books`, `stamps`, `names`, `links`, `state`, `since` |
| `eventOdds(eventId, { ... })` | `GET /v1/feed/odds/{eventId}` | `markets`, `books`, `stamps`, `names`, `state` |
| `history(eventId, { ... })` | `GET /v1/feed/history/{eventId}` | `markets`, `books`, `limit` |
| `live({ ... })` | `GET /v1/feed/live` | `league`, `books`, `markets`, `stamps`, `links`, `state` |
| `scores({ ... })` | `GET /v1/feed/scores` | `league`, `eventId` |
| `injuries({ ... })` | `GET /v1/feed/injuries` | `league`, `team` |
| `depth({ league, ... })` | `GET /v1/feed/depth?league=` | `markets`, `books` |
| `depth({ eventId, ... })` | `GET /v1/feed/depth/{eventId}` | `markets`, `books` |
| `uptime({ ... })` | `GET /v1/feed/uptime` | `books` |
| `oddsChanges(league, { ... })` | `GET /v1/feed/odds?league=` with `since` | the `odds` params, plus `interval` |
| `stream(subscriptions)` | `wss://api.oddsfloor.com/v1/feed/ws` | up to 20 subscribes |

Params are named as the docs name them. A list (`league`, `markets`, `books`, `eventId` on scores) takes an array or
a comma string. `stamps`, `names` and `links` take `true`. A param you leave out isn't sent, and a name the docs
don't use throws a `TypeError` before any request goes out. For a param the docs add later, every method takes
`extra`, sent as given: `client.odds("nba", { extra: { newParam: "x" } })`.

The full league with every market is tens of MB, so set `markets` and `books` when you can, and use `oddsChanges()`
or the stream instead of pulling the whole league again.

## Only what changed: `oddsChanges()`

It asks with `since=0`, then sends back each `version` it gets, and goes back to `since=0` after a
`"version": null` answer. Each answer is yielded as the API sent it. A `Board` takes them in order:

```js
import { Board, Client } from "oddsfloor";
const client = new Client();
const board = new Board();
for await (const answer of client.oddsChanges("nfl", { markets: ["moneyline"], interval: 2 })) {
  board.apply(answer); // a whole league replaces the copy; a changes answer is applied in the docs' order
}
```

`interval` is the seconds between asks (default 1). Keep the other params the same from one ask to the next: a
`version` belongs to the league list and params it was asked with.

## The stream and the Board

```js
const board = new Board();
for await (const frame of client.stream([{ league: "nba", markets: ["moneyline", "spread", "total"] }])) {
  board.apply(frame); // snapshot replaces the copy, changes apply removed first, then prices
  const price = board.price({ event: "ev_rJFfJLTKdTwq61rm", market: "moneyline", book: "draftkings", outcome: "Philadelphia 76ers", alt: false });
}
```

- `stream()` signs in with the `x-api-key` header, sends each subscribe as you wrote it (plus `op: "subscribe"`),
  and yields every frame (`hello`, `subscribed`, `snapshot`, `changes`, `pong`, `error`) as parsed JSON.
- Subscribes take the docs' fields: `channel` (`"live"` or `"depth"`, or leave it out for pregame odds), `league`
  or `leagues`, `markets`, `books`, `stamps`, `links`, `state`, plus `extra` for a field the docs add later.
  Any other field, or an `op` other than `subscribe`, throws.
- On close 1001 (a restart), 1012 (your plan changed), a dropped connection, or 75 seconds without a ping or a
  frame, it reconnects and subscribes again. The API then sends a fresh `snapshot`, which replaces the Board's copy.
  Reconnects back off: a random wait up to 0.5 s, then up to 1 s, 2 s and so on to 30 s, starting over once a
  connection has stayed up a minute.
- Any 4xxx close (4401 key refused, 4429 a fourth socket or too many messages, 4408 too far behind), 1008, 1009, a
  frame that isn't JSON, an HTTP 401 or a redirect on connect end the loop with an `OddsFloorError`. An HTTP 503 on
  connect is tried again. A frame has no size cap.
- If your loop falls behind, the socket stops reading until you catch up, and the API merges what you missed.
- `stream.close()`, or leaving the loop, closes the socket. A key can hold 3 sockets at once.

`Board`:

| | |
|---|---|
| `new Board(sub?)` | follows one `sub`; without one, the first snapshot's |
| `apply(frame)` | takes a frame or an `odds()` answer; returns `false` for one it ignored |
| `price(line)` | the current price for the docs' whole key; a key field you leave out counts as `null`, and a `bookPlayer` you leave out as `player` |
| `find(filter)` | every price whose fields match the ones you give |
| `games()` | each game held, with its current `prices` |
| `size`, `ready`, `serverNow`, `channel` | |

It keys prices as the docs say: `event`, `market`, `book`, `outcome`, `player`, `bookPlayer`, `line`, `alt` (on live:
`book`, `league`, `home`, `away`, `start`, then `market`, `outcome`, `player`, `bookPlayer`, `line`). Prices from a
snapshot get their `event`, `market` and `book` added, so every price has the flat shape a `changes` frame uses.
In TypeScript, `new Board<ChangedPrice>()` (or `LiveChangedPrice`, `ChangedLadder`) types the prices it returns.

## Errors

Everything the library throws while talking to the API is an `OddsFloorError`:

```js
import { OddsFloorError } from "oddsfloor";
try {
  await client.live({ league: "nba" });
} catch (error) {
  if (error instanceof OddsFloorError) console.log(error.status, error.message, error.body);
}
```

- `status`: the HTTP status, or `undefined` when there was no HTTP answer. `closeCode`: the stream's close code.
  `message`: the API's `error` sentence. `body`: the raw body text. `retryAfter`: seconds, on a 429.
- 401: no key, or a wrong, replaced, revoked, turned off or expired key. 403: a part of the feed that isn't on your
  key, and the message says which. 409: the game has started (use `live()`). 503: try again.
- A 429 with `retry-after` waits that long, 60 seconds at most, and asks once more, so a call can take up to a
  minute longer. A second 429 is thrown. `retryOn429: false` throws the first one at once. Nothing else is retried.
- A network failure, a timeout, a 200 that isn't JSON and a missing key are `OddsFloorError`s too, with the
  original error as `cause`.

## MCP server

The package also runs an MCP server, so an AI assistant (Claude Desktop, Claude Code, Cursor or any other MCP client)
can pull odds with your own key. It needs a key from [oddsfloorapi.com](https://oddsfloorapi.com/); a free 3-day trial
key works. Nothing to install beyond Node 20 or newer: the client starts it with `npx -y oddsfloor mcp`.

Claude Code:

```bash
claude mcp add --transport stdio oddsfloor --env ODDSFLOOR_API_KEY=ofk_your_key_here -- npx -y oddsfloor mcp
```

Claude Desktop (Settings, Developer, Edit Config, which opens `claude_desktop_config.json`) and Cursor (`~/.cursor/mcp.json`
for every project, or `.cursor/mcp.json` in one) take the same block:

```json
{
  "mcpServers": {
    "oddsfloor": {
      "command": "npx",
      "args": ["-y", "oddsfloor", "mcp"],
      "env": { "ODDSFLOOR_API_KEY": "ofk_your_key_here" }
    }
  }
}
```

On Windows, if the client can't start `npx`, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "oddsfloor", "mcp"]`.
The key sits in that config file on your own machine: don't commit one with your key in it.

| Tool | What it gives the assistant | Route |
|---|---|---|
| `get_key_info` | Your key's name, rate limit and end date | `GET /v1/feed/me` |
| `list_books` | Every book on the feed, with the key to filter on | `GET /v1/feed/books` |
| `list_leagues` | Leagues on the board, with game counts | `GET /v1/feed/leagues` |
| `list_events` | Games: id, league, start, teams, status | `GET /v1/feed/events` |
| `get_odds` | Pregame prices for a league, by market and book | `GET /v1/feed/odds?league=` |
| `get_event_odds` | One game, every market, with previous and opening prices | `GET /v1/feed/odds/{eventId}` |
| `get_best_prices` | The best price per side and line, the books that have it, how many quote it | `GET /v1/feed/odds?league=` or `/v1/feed/odds/{eventId}` |
| `get_live_odds` | In-play prices, one entry per book per game | `GET /v1/feed/live` |
| `get_line_history` | Every stored move of one game's lines | `GET /v1/feed/history/{eventId}` |
| `get_exchange_depth` | Exchange order books: each price level and the dollars on it | `GET /v1/feed/depth?league=` or `/v1/feed/depth/{eventId}` |
| `get_book_uptime` | Each book's feed: up or down now, and over the last hour, day and week | `GET /v1/feed/uptime` |
| `get_scores` | Live score and clock (add-on) | `GET /v1/feed/scores` |
| `get_injuries` | Injury reports (add-on) | `GET /v1/feed/injuries` |

A league with every market is far more than an assistant can read at once, so the odds tools default to moneyline,
spread and total and each book's main line (name other markets, or set `alternates`, to get more), and a price's empty
player fields are left out. An answer still over 60,000 characters is cut, with a `truncated` note saying how much was
left out and how to narrow the ask. Errors come back as text the assistant can act on: a missing or refused key, a part
of the feed that isn't on your key, a game that has started, or a `429` with the seconds to wait.

Settings, all environment variables:

- `ODDSFLOOR_API_KEY`: your key. `ODDSFLOOR_KEY`, the library's own, works too.
- `ODDSFLOOR_MCP_MAX_CHARS`: the most characters one answer may be. Default 60000.
- `ODDSFLOOR_BASE_URL`: for testing against another server. Defaults to `https://api.oddsfloor.com`.

The server writes your key nowhere: not to its output, its log or an error.

## Docs

Every route, field and limit: [oddsfloorapi.com/api-docs](https://oddsfloorapi.com/api-docs). As an OpenAPI 3.1 file:
[oddsfloorapi.com/openapi.json](https://oddsfloorapi.com/openapi.json).

MIT license.
