"""live_board: keep a local copy of one league current with Board, and print a summary line.

Opens one WebSocket subscription (moneyline, spread and total) and hands every
`snapshot` and `changes` frame to a Board, which keeps the copy the way the docs
say: a snapshot replaces it, and a changes frame applies `events.removed`, then
`removed`, then `prices`, then `events.added`. About every 5 seconds it prints how
many games the copy holds, how many prices moved or came down since the last
line, and the current price of one moneyline, read back from the copy.

    pip install "oddsfloor[stream]"
    export ODDSFLOOR_KEY=ofk_your_key_here
    python live_board.py nba        # any league slug; default nfl

Stop it with Ctrl+C. Keep your key on your server.
"""
import os
import sys
import time
from datetime import datetime

from oddsfloor import Board, Client, OddsFloorError

MARKETS = ["moneyline", "spread", "total"]
EVERY = 5  # seconds between summary lines. A line prints when a frame comes in after that.


def american(n):
    return f"+{n}" if n > 0 else str(n)


def plural(n, word):
    """"1 game", "2 games"."""
    return f"{n} {word}" if n == 1 else f"{n} {word}s"


def line_from_snapshot(data):
    """The identity of the first moneyline price in a snapshot body (the GET /v1/feed/odds shape)."""
    for event in data["events"]:
        for market in event["markets"]:
            if market["market"] != "moneyline":
                continue
            for entry in market["books"]:
                for price in entry["prices"]:
                    return {"event": event["id"], "market": "moneyline", "book": entry["book"],
                            "outcome": price["outcome"], "player": price["player"],
                            "bookPlayer": price["bookPlayer"], "line": price["line"], "alt": price["alt"]}
    return None


def line_from_changes(prices):
    """The identity of the first moneyline price in a changes frame's `prices`."""
    for p in prices:
        if p["market"] == "moneyline":
            return {k: p[k] for k in ("event", "market", "book", "outcome", "player", "bookPlayer", "line", "alt")}
    return None


def main():
    key = os.environ.get("ODDSFLOOR_KEY")
    if not key:
        print("Set ODDSFLOOR_KEY to your API key first.")
        return 1
    league = sys.argv[1] if len(sys.argv) > 1 else "nfl"
    client = Client(api_key=key)
    board = Board()

    watch = None      # one line we read back from the board on every summary
    moved = pulled = 0
    last_line = time.monotonic()

    subscription = {"league": league, "markets": MARKETS}  # the client sends it as a subscribe op
    print(f"Keeping {league} {', '.join(MARKETS)} current. The first snapshot can take a few seconds.")
    try:
        with client.stream([subscription]) as frames:  # the socket closes when this block ends
            for frame in frames:
                kind = frame.get("type")
                if kind == "error":
                    print(f"error: {frame['error']}")
                    return 1
                if kind not in ("snapshot", "changes"):
                    continue

                board.apply(frame)
                if kind == "snapshot":
                    watch = line_from_snapshot(frame["data"])
                else:
                    moved += len(frame["prices"])
                    pulled += len(frame["removed"])
                    if watch is None:
                        watch = line_from_changes(frame["prices"])

                if kind == "changes" and time.monotonic() - last_line < EVERY:
                    continue
                last_line = time.monotonic()

                games = list(board.games())
                stamp = datetime.fromtimestamp(frame["serverNow"] / 1000).strftime("%H:%M:%S")
                summary = f"{stamp}  {league}  {plural(len(games), 'game')}  {moved} moved  {pulled} pulled"
                if watch is not None:
                    held = board.price(**watch)  # the line's whole identity, by the API's own field names
                    if held is None:
                        summary += f"  | {watch['outcome']} moneyline at {watch['book']}: gone"
                        watch = None  # take another one from the next changes frame
                    else:
                        summary += f"  | {watch['outcome']} moneyline at {watch['book']}: {american(held['american'])}"
                print(summary)
                moved = pulled = 0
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
