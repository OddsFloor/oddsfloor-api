"""Bodies and frames from the public docs (https://oddsfloorapi.com/api-docs.md).

The JSON in quotes is copied from the docs byte for byte. Where the docs write a
placeholder (`"..."`) or give a frame only as a table of fields, the code below fills it
in, and each fill says so. Each function returns a fresh copy, since a Board keeps the
dicts it's given.
"""

from __future__ import annotations

import json
from typing import Any, Dict

# `GET /v1/feed/odds?league=`, from the docs.
_ODDS_BODY = """
{ "serverNow": 1796101800000, "count": 1,
  "events": [ {
    "id": "ev_rJFfJLTKdTwq61rm", "league": "nba", "sport": "basketball", "start": "2026-12-02T00:10:00.000Z",
    "home": "Philadelphia 76ers", "away": "Memphis Grizzlies", "status": "upcoming",
    "markets": [
      { "market": "moneyline", "books": [
        { "book": "draftkings", "prices": [
          { "outcome": "Philadelphia 76ers", "player": null, "bookPlayer": null, "playerId": null, "line": null, "alt": false, "american": -225, "decimal": 1.444, "readAt": "2026-12-01T04:33:52.713Z" },
          { "outcome": "Memphis Grizzlies",  "player": null, "bookPlayer": null, "playerId": null, "line": null, "alt": false, "american": 175,  "decimal": 2.75,  "readAt": "2026-12-01T04:33:52.713Z" } ] } ] },
      { "market": "spread", "books": [ "..." ] },
      { "market": "points", "books": [
        { "book": "fanduel", "prices": [
          { "outcome": "Over", "player": "Tyrese Maxey", "bookPlayer": "Tyrese Maxey", "playerId": "pl_Qm4vT8rLx2Ka", "line": 27.5, "alt": false, "american": -114, "decimal": 1.877, "readAt": "2026-12-01T05:01:12.408Z" } ] } ] } ] } ] }
"""

# The `"full": false` answer from the docs' "Only what changed" section. The docs: "It's
# the same identity the WebSocket's `changes` frames use", and the odds row of the socket's
# changes table lists these same fields.
_ODDS_CHANGES = """
{ "serverNow": 1796101801000, "version": "lx9k2a7f.1z41", "full": false,
  "prices": [ { "event": "ev_rJFfJLTKdTwq61rm", "market": "moneyline", "book": "draftkings", "outcome": "Philadelphia 76ers", "player": null, "bookPlayer": null, "playerId": null, "line": null, "alt": false, "american": -230, "decimal": 1.435, "readAt": "2026-12-01T04:34:10.002Z" } ],
  "removed": [ { "event": "ev_rJFfJLTKdTwq61rm", "market": "spread", "book": "fanduel", "outcome": "Memphis Grizzlies", "player": null, "bookPlayer": null, "playerId": null, "line": 6.5, "alt": true } ],
  "events": { "added": [ { "id": "ev_Q2b8...", "league": "nba", "sport": "basketball", "start": "...", "home": "...", "away": "...", "status": "upcoming" } ], "removed": [ "ev_7Hn3..." ] } }
"""

# `GET /v1/feed/live`, from the docs.
_LIVE_BODY = """
{ "serverNow": 1796101800000, "count": 1,
  "games": [ {
    "book": "bet365", "league": "nba", "event": "ev_8sKq2LwPzT4mXv1R", "home": "Sacramento Kings", "away": "New Orleans Pelicans",
    "start": "2026-12-01T03:10:00.000Z", "readAt": "2026-12-01T05:09:59.520Z", "ageMs": 480,
    "prices": [ { "market": "moneyline", "outcome": "Sacramento Kings", "player": null, "bookPlayer": null, "playerId": null, "line": null, "american": -140, "decimal": 1.714, "readAt": "2026-12-01T05:09:59.519Z" } ] } ] }
"""

# `GET /v1/feed/depth/{eventId}`, from the docs.
_DEPTH_ONE_GAME = """
{ "serverNow": 1796101800000,
  "event": { "id": "ev_rJFfJLTKdTwq61rm", "league": "nba", "sport": "basketball", "home": "Philadelphia 76ers", "away": "Memphis Grizzlies", "status": "upcoming", "...": "..." },
  "feeds": { "novig": { "feedAt": "2026-12-01T05:10:24.745Z", "ageMs": 2043 } },
  "count": 1,
  "ladders": [
    { "book": "novig", "market": "moneyline", "outcome": "Philadelphia 76ers", "player": null, "bookPlayer": null, "playerId": null, "line": null,
      "readAt": "2026-12-01T05:10:25.571Z", "totalDollars": 19314.62,
      "levels": [ { "american": -190, "decimal": 1.52671756, "dollars": 18184.46, "orders": 3, "largest": 17728.81 },
                  { "american": -194, "decimal": 1.51515152, "dollars": 1130.16, "orders": 3, "largest": 717 } ] } ] }
"""

EVENT = "ev_rJFfJLTKdTwq61rm"
GONE = "ev_7Hn3..."  # the id the docs' changes example removes
NEW = "ev_Q2b8..."  # the id the docs' changes example adds


def _spread_book() -> Dict[str, Any]:
    # FILL for the docs' `{ "market": "spread", "books": [ "..." ] }`. It holds the FanDuel
    # line the docs' changes example removes (Memphis +6.5, an alternate), its other side,
    # and FanDuel's main line, so a removal can be told apart from a wipe.
    def price(outcome: str, line: float, alt: bool, american: int, decimal: float) -> Dict[str, Any]:
        return {
            "outcome": outcome, "player": None, "bookPlayer": None, "playerId": None,
            "line": line, "alt": alt, "american": american, "decimal": decimal,
            "readAt": "2026-12-01T04:33:52.713Z",
        }

    return {
        "book": "fanduel",
        "prices": [
            price("Philadelphia 76ers", -5.5, False, -110, 1.909),
            price("Memphis Grizzlies", 5.5, False, -110, 1.909),
            price("Philadelphia 76ers", -6.5, True, 105, 2.05),
            price("Memphis Grizzlies", 6.5, True, -135, 1.741),
        ],
    }


def odds_body() -> Dict[str, Any]:
    body = json.loads(_ODDS_BODY)
    body["events"][0]["markets"][1]["books"] = [_spread_book()]
    # FILL: the docs' changes example removes "ev_7Hn3...", so the copy needs that game,
    # with one price, for the removal to have something to take away.
    gone = {
        "id": GONE, "league": "nba", "sport": "basketball", "start": "2026-12-02T01:10:00.000Z",
        "home": "Boston Celtics", "away": "Chicago Bulls", "status": "upcoming",
        "markets": [{"market": "moneyline", "books": [{"book": "draftkings", "prices": [
            {"outcome": "Boston Celtics", "player": None, "bookPlayer": None, "playerId": None,
             "line": None, "alt": False, "american": -300, "decimal": 1.333, "readAt": "2026-12-01T04:33:52.713Z"},
        ]}]}],
    }
    body["events"].append(gone)
    body["count"] = 2
    return body


def odds_changes() -> Dict[str, Any]:
    return json.loads(_ODDS_CHANGES)


def odds_snapshot_frame(sub: str = "odds|nba|*|*") -> Dict[str, Any]:
    # The docs: "`snapshot` | `sub`, `serverNow`, `data`: the same body as `GET /v1/feed/odds?league=`".
    return {"type": "snapshot", "sub": sub, "serverNow": 1796101800000, "data": odds_body()}


def odds_changes_frame(sub: str = "odds|nba|*|*") -> Dict[str, Any]:
    # The docs: "`changes` | `sub`, `serverNow`, `prices`, `removed`, and `events` or
    # `scores` where they apply". Built from the REST changes example, which the docs say
    # uses the socket's identity.
    changes = odds_changes()
    return {
        "type": "changes",
        "sub": sub,
        "serverNow": changes["serverNow"],
        "prices": changes["prices"],
        "removed": changes["removed"],
        "events": changes["events"],
    }


def live_body() -> Dict[str, Any]:
    return json.loads(_LIVE_BODY)


def depth_league_body() -> Dict[str, Any]:
    # The docs: "The league route answers `{ serverNow, feeds, count, events: [ { ...event,
    # ladders: [...] } ] }`". Built from the one-game example in that shape. The docs' event
    # carries a `"...": "..."` placeholder: kept, since a Board keeps every field it's sent.
    one = json.loads(_DEPTH_ONE_GAME)
    return {
        "serverNow": one["serverNow"],
        "feeds": one["feeds"],
        "count": 1,
        "events": [{**one["event"], "ladders": one["ladders"]}],
    }
