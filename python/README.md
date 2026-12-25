# oddsfloor for Python

The Python client for the OddsFloor odds API: sportsbook prices over REST and a
WebSocket, plus a `Board` that keeps a local copy of them current.

Full API docs: https://oddsfloorapi.com/api-docs

## Install

```bash
pip install oddsfloor              # REST: standard library only, no dependencies
pip install "oddsfloor[stream]"    # adds the WebSocket stream (websockets 15 to 17)
```

Python 3.9 or newer.

## Quickstart

```python
from oddsfloor import Client
client = Client()  # reads ODDSFLOOR_KEY from the environment, or Client(api_key="...")
print(client.odds("nba", markets="moneyline")["events"])
```

Keep your key server-side. Don't put it in a web page or a public repo. Every method
returns the API's JSON as plain dicts and lists, exactly as it came, new fields included.

## Methods

Lists can be a list or a comma string (`["nba", "nhl"]` or `"nba,nhl"`), with spaces
trimmed. Flags take `True` or `False` and go out as `1` or not at all. Leave an argument
out and it isn't sent. Every method also takes `extra={...}`: query params the docs add
after this release, sent as given. A name a method doesn't take raises a `TypeError`.

| Method | Route | Arguments |
|---|---|---|
| `me()` | `GET /v1/feed/me` | |
| `books()` | `GET /v1/feed/books` | |
| `leagues()` | `GET /v1/feed/leagues` | |
| `events(league=None, status=)` | `GET /v1/feed/events` | `status`: `upcoming`, `started`, `all` |
| `odds(league, markets=, books=, stamps=, names=, links=, state=, since=)` | `GET /v1/feed/odds?league=` | `league` required |
| `event_odds(event_id, markets=, books=, stamps=, names=, state=)` | `GET /v1/feed/odds/{eventId}` | |
| `history(event_id, markets=, books=, limit=)` | `GET /v1/feed/history/{eventId}` | |
| `live(league=None, books=, markets=, stamps=, links=, state=)` | `GET /v1/feed/live` | |
| `scores(league=None, event_id=)` | `GET /v1/feed/scores` | add-on; `event_id` is sent as `eventId` |
| `injuries(league=None, team=)` | `GET /v1/feed/injuries` | add-on; `team` is one team |
| `depth(league)` or `depth(event_id=)`, with `markets=`, `books=` | `GET /v1/feed/depth?league=` or `/v1/feed/depth/{eventId}` | one of `league` or `event_id` |
| `uptime(books=)` | `GET /v1/feed/uptime` | |
| `odds_changes(league, ..., interval=1.0)` | `GET /v1/feed/odds?league=&since=` | keeps the `version` for you |
| `stream(subscriptions)` | `wss://api.oddsfloor.com/v1/feed/ws` | needs `oddsfloor[stream]` |

`Client(api_key=None, base_url="https://api.oddsfloor.com", timeout=30, retry_on_429=True)`.
The stream uses the same host. `timeout` is the seconds a request may wait with no bytes
arriving. Each call opens its own connection and sends the user agent
`oddsfloor-python/<version>`. A redirect is never followed, so your key never goes to
another host: it raises with the status and where it pointed.

## Only what changed: `since`

Ask with `since=0` for the full league and a `version`, then send that `version` back to
get only what changed. `odds_changes` keeps the `version`; a `Board` applies each answer:

```python
from oddsfloor import Board
board = Board(channel="odds")
for answer in client.odds_changes("nfl", markets=["moneyline", "spread", "total"]):
    board.apply_answer(answer)
```

A `"version": null` answer is a full league; the next ask is `since=0`. An error ends the
loop, and the poller keeps its `version` for the next one.

## WebSocket stream

```python
from oddsfloor import Board
board = Board()
for frame in client.stream({"league": "nba", "markets": ["moneyline", "spread", "total"]}):
    board.apply(frame)
    if frame["type"] == "changes":
        for p in frame["prices"]:
            print(p["book"], p["outcome"], p["line"], p["american"])
```

Subscriptions are the docs' subscribe ops without the `op`: `{"league": "nba"}`,
`{"channel": "live", "league": "nba"}`, `{"channel": "depth", "league": "nba"}`, with
`"stamps": True` or `"links": True` if you want them. Pass one or a list. A field the docs
don't name raises before anything is sent; one they add later goes in `"extra": {...}`.

Every frame comes through as a dict (`hello`, `subscribed`, `snapshot`, `changes`, `pong`,
`unsubscribed`, `error`). The stream:

- signs in with your key in the `x-api-key` header,
- keeps to 20 subscriptions per socket and 30 messages per 10 seconds,
- reconnects and subscribes again after close code `1001` (the service restarted), `1012`
  (your plan changed), a dropped line or an HTTP `503` on the connect. Each wait is a
  random part of a cap that doubles from 0.5 to 30 seconds, and starts over once a
  connection has stayed up a minute,
- raises `OddsFloorError` on an HTTP `401` or a redirect on the connect, on a frame that
  isn't JSON, and on close codes `1008`, `1009` (a frame too big) and `4401`, `4408`, `4429`.

`subscribe(...)`, `unsubscribe(...)`, `ping()` and `close()` work while it's open.
`close()` works from any thread and returns within about a second, even mid wait.

## Board

A `Board` holds one subscription. `Board()` takes the `sub` of the first snapshot it sees;
`Board("odds|nba|*|*")` binds to one up front. A `snapshot` replaces the copy. A `changes`
frame is applied in the docs' order: games removed, then prices removed, then prices
added or moved, then games added (live: `scores`).

```python
board.games()                                   # every game, as the API sent it
board.prices(event="ev_...", market="spread")   # every price matching these fields
board.price(event="ev_...", market="moneyline", book="draftkings", outcome="Philadelphia 76ers")
```

Match on the API's field names. `price()` returns the one match or `None`, and raises
`LookupError` when more than one matches: name more of the line (`line`, `alt`, `player`,
`bookPlayer`). A missing `bookPlayer` counts as equal to `player`. On the live channel a
game is one book's game.

## Errors

Everything the client raises about a call is an `OddsFloorError` with `status`, `message`
(the API's `error` sentence) and `body`. No answer or a timeout: `status` is `None` and
`__cause__` is the original error. A `200` that isn't JSON: `status` is `200`. A socket
close: `status` is `None` and `close_code` says which.

```python
from oddsfloor import OddsFloorError
try:
    client.event_odds("ev_rJFfJLTKdTwq61rm")
except OddsFloorError as e:
    print(e.status, e.message)  # 409: the game has started, its prices are on live()
```

- `401`: no key, a wrong key, or one replaced, revoked, turned off or past its end date.
- `403`: a part of the feed that isn't on your key. The message says which.
- `409`: the game has started (`event_odds`, `depth(event_id=)`). Use `live()`.
- `429`: over your per-minute limit. The client waits `retry-after` once (60 seconds at
  most, so a call can block that long) and asks again; a second `429` is raised with
  `e.retry_after`. `retry_on_429=False` raises the first one at once.
- `503`: couldn't be read this moment. Not retried: ask again.

## Tests and license

`pip install -e ".[stream]" pytest`, then `python -m pytest` (no network; the live test
runs only with `ODDSFLOOR_KEY` set). MIT license, in `LICENSE`.
