"""line_moves: print every price that moves in one league, as it moves.

Keeps one WebSocket subscription open (moneyline, spread and total) and prints
each entry of every `changes` frame: `prices` (new, or its number moved) and
`removed` (a book took the line down). The `snapshot` frame names the games,
so each line can say which game it's on.

    pip install "oddsfloor[stream]"
    export ODDSFLOOR_KEY=ofk_your_key_here
    python line_moves.py nba        # any league slug; default nfl

Stop it with Ctrl+C. Keep your key on your server.
"""
import os
import sys
from datetime import datetime

from oddsfloor import Client, OddsFloorError

MARKETS = ["moneyline", "spread", "total"]


def american(n):
    return f"+{n}" if n > 0 else str(n)


def plural(n, word):
    """"1 game", "2 games"."""
    return f"{n} {word}" if n == 1 else f"{n} {word}s"


def side(p):
    """The side of a price as a person reads it: "Philadelphia 76ers -6.5", "Over 221.5"."""
    name = f'{p["player"]} {p["outcome"]}' if p.get("player") else p["outcome"]
    if p.get("line") is None:
        return name
    line = f'{p["line"]:+g}' if p["market"].startswith("spread") else f'{p["line"]:g}'
    return f"{name} {line}"


def clock(server_now_ms):
    return datetime.fromtimestamp(server_now_ms / 1000).strftime("%H:%M:%S")


def main():
    key = os.environ.get("ODDSFLOOR_KEY")
    if not key:
        print("Set ODDSFLOOR_KEY to your API key first.")
        return 1
    league = sys.argv[1] if len(sys.argv) > 1 else "nfl"
    client = Client(api_key=key)
    games = {}  # event id -> "Away @ Home"

    subscription = {"league": league, "markets": MARKETS}  # the client sends it as a subscribe op
    print(f"Watching {league} {', '.join(MARKETS)}. The first snapshot can take a few seconds.")
    try:
        with client.stream([subscription]) as frames:  # the socket closes when this block ends
            for frame in frames:
                kind = frame.get("type")

                if kind == "subscribed":
                    print(f"subscribed: {frame['sub']}")

                elif kind == "error":
                    print(f"error: {frame['error']}")
                    return 1

                elif kind == "snapshot":
                    # The same body as GET /v1/feed/odds?league=. A second one for the same sub
                    # replaces everything, so start the game names over.
                    games = {ev["id"]: f'{ev["away"]} @ {ev["home"]}' for ev in frame["data"]["events"]}
                    print(f"{clock(frame['serverNow'])}  snapshot: {plural(len(games), 'game')}")

                elif kind == "changes":
                    t = clock(frame["serverNow"])
                    # `events` is only there when a game came or went. Names are taken in first
                    # here so the prices below can say which game they're on; a local copy of the
                    # prices themselves follows the docs' order (see live_board.py).
                    came_and_went = frame.get("events") or {}
                    for event_id in came_and_went.get("removed", []):
                        print(f"{t}  game off the board: {games.pop(event_id, event_id)}")
                    for ev in came_and_went.get("added", []):
                        verb = "updated" if ev["id"] in games else "on the board"
                        games[ev["id"]] = f'{ev["away"]} @ {ev["home"]}'
                        print(f"{t}  game {verb}: {games[ev['id']]}")
                    for p in frame["removed"]:
                        print(f"{t}  {p['book']:<14} {'pulled':>6}  {p['market']:<10} {side(p)}  [{games.get(p['event'], p['event'])}]")
                    for p in frame["prices"]:
                        print(f"{t}  {p['book']:<14} {american(p['american']):>6}  {p['market']:<10} {side(p)}  [{games.get(p['event'], p['event'])}]")
    except KeyboardInterrupt:
        print("\nStopped.")
    except OddsFloorError as e:
        print(f"The API refused the stream: {e}")
        return 1
    return 0


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")  # a narrow console code page can't print every name
    sys.exit(main())
