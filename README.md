# OddsFloor API clients

Official Python and JavaScript clients for the [OddsFloor odds API](https://oddsfloorapi.com/): sportsbooks, exchanges and prediction markets in one JSON shape, over REST and WebSocket.

- **Docs:** https://oddsfloorapi.com/api-docs
- **OpenAPI 3.1:** [openapi.json](openapi.json), also at https://oddsfloorapi.com/openapi.json
- **Key:** start a free 3-day trial key at https://oddsfloorapi.com/

The clients are thin. Each method is one route in the docs, takes the params the docs name, and gives back the API's own JSON untouched, so a field the API adds reaches your code without a new release.

## Install

Python 3.10 or later:

```bash
pip install oddsfloor              # REST, standard library only
pip install "oddsfloor[stream]"    # adds the WebSocket stream
```

Node 20 or later:

```bash
npm install oddsfloor
```

## Your key

Both clients read it from `ODDSFLOOR_KEY`, or take it when you make the client. Keep your key on your server: never in a web page, an app you ship or a public repo. If it leaks, tell us and we'll replace it.

## Quickstart: Python

```python
from oddsfloor import Client

client = Client()  # reads ODDSFLOOR_KEY
data = client.odds("nba", markets=["moneyline"])
for event in data["events"]:
    print(event["away"], "@", event["home"], event["start"])
```

## Quickstart: JavaScript

```js
import { Client } from "oddsfloor";

const client = new Client(); // reads ODDSFLOOR_KEY
const { events } = await client.odds("nba", { markets: ["moneyline"] });
for (const e of events) console.log(e.away, "@", e.home, e.start);
```

## Prices pushed to you

Subscribe once and get each price whose number moved. The first frame is the full board.

```python
for frame in client.stream([{"league": "nfl", "markets": ["moneyline"]}]):
    if frame["type"] == "changes":
        for p in frame["prices"]:
            print(p["book"], p["outcome"], p["american"])
```

```js
for await (const frame of client.stream([{ league: "nfl", markets: ["moneyline"] }])) {
  if (frame.type === "changes") for (const p of frame.prices) console.log(p.book, p.outcome, p.american);
}
```

`Board` keeps a local copy of a subscription current from those frames. See `examples/live_board`.

## Methods

| Python | JavaScript | Route |
|---|---|---|
| `me()` | `me()` | `GET /v1/feed/me` |
| `books()` | `books()` | `GET /v1/feed/books` |
| `leagues()` | `leagues()` | `GET /v1/feed/leagues` |
| `events(league=None, ...)` | `events({ league, ... })` | `GET /v1/feed/events` |
| `odds(league, markets=None, books=None, ...)` | `odds(league, { markets, books, ... })` | `GET /v1/feed/odds?league=` |
| `event_odds(event_id, ...)` | `eventOdds(eventId, { ... })` | `GET /v1/feed/odds/{eventId}` |
| `history(event_id, ...)` | `history(eventId, { ... })` | `GET /v1/feed/history/{eventId}` |
| `live(league=None, ...)` | `live({ league, ... })` | `GET /v1/feed/live` |
| `scores(league=None, event_id=None)` | `scores({ league, eventId })` | `GET /v1/feed/scores` |
| `injuries(league=None, team=None)` | `injuries({ league, team })` | `GET /v1/feed/injuries` |
| `depth(league=None, event_id=None, ...)` | `depth({ league, eventId, ... })` | `GET /v1/feed/depth?league=` or `/v1/feed/depth/{eventId}` |
| `uptime(books=None)` | `uptime({ books })` | `GET /v1/feed/uptime` |
| `stream(subscriptions)` | `stream(subscriptions)` | `wss://api.oddsfloor.com/v1/feed/ws` |

Every param is in the docs. Errors come back as `OddsFloorError`, with the HTTP `status` and the API's own `error` message. A `403` says which part of the feed isn't on your key.

## MCP server

The JavaScript package also runs an MCP server, so an AI assistant (Claude Desktop, Claude Code, Cursor or any other MCP
client) can pull odds with your own key. It needs a key from https://oddsfloorapi.com/; a free 3-day trial key works.

```bash
claude mcp add --transport stdio oddsfloor --env ODDSFLOOR_API_KEY=ofk_your_key_here -- npx -y oddsfloor mcp
```

Claude Desktop and Cursor take this block in their MCP config:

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

Its 13 tools cover every REST route: books, leagues, games, odds for a league or one game, the best price per side,
in-play prices, line history, exchange order books, book uptime, scores and injuries. The list, the settings and the
Windows note are in [js/README.md](js/README.md#mcp-server).

## Examples

Runnable, in both languages, in [examples/](examples/):

- `best_price`: the best price for each side of every NFL moneyline across the books on your key.
- `line_moves`: every price that moves in one league, printed as it moves.
- `live_board`: a local copy of a league kept current with `Board`, with a summary line every few seconds.
- `injuries_props`: injury reports joined to player prop prices on `playerId`.

## In this repo

| Folder | What's there |
|---|---|
| [python/](python/) | The Python package, `oddsfloor` on PyPI |
| [js/](js/) | The JavaScript package, `oddsfloor` on npm |
| [examples/](examples/) | The examples above |
| [openapi.json](openapi.json) | Every REST route, param, response and error, as OpenAPI 3.1 (the socket is in `x-websocket`) |
| [server.json](server.json) | The MCP server's entry for the MCP registry |

## License

MIT. See [LICENSE](LICENSE).
