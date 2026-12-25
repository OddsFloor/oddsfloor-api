"""best_price: the best price for each side of every NFL moneyline, across every book on your key.

One REST call, GET /v1/feed/odds?league=nfl&markets=moneyline, then a small table:
for each game and side, the highest price any book has up, which books have it,
and how many books quote that side at all.

    pip install oddsfloor
    export ODDSFLOOR_KEY=ofk_your_key_here
    python best_price.py

Keep your key on your server. This reads it from the environment, never from the code.
"""
import os
import sys
from datetime import datetime

from oddsfloor import Client, OddsFloorError


def american(n):
    return f"+{n}" if n > 0 else str(n)


def plural(n, word):
    """"1 game", "2 games"."""
    return f"{n} {word}" if n == 1 else f"{n} {word}s"


def local_time(iso):
    # "2026-12-02T00:10:00.000Z" -> "12-01 19:10" in this machine's time zone
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone().strftime("%m-%d %H:%M")


def best_by_side(event):
    """{outcome: {"best": price, "books": [books at that price], "quotes": n}} for one game."""
    sides = {}
    for market in event["markets"]:
        if market["market"] != "moneyline":
            continue
        for entry in market["books"]:
            for price in entry["prices"]:
                side = sides.setdefault(price["outcome"], {"best": None, "books": [], "quotes": 0})
                side["quotes"] += 1
                if side["best"] is None or price["decimal"] > side["best"]["decimal"]:
                    side["best"], side["books"] = price, [entry["book"]]
                elif price["decimal"] == side["best"]["decimal"]:
                    side["books"].append(entry["book"])
    return sides


def book_list(books, show=3):
    books = sorted(books)
    more = f" +{len(books) - show} more" if len(books) > show else ""
    return ", ".join(books[:show]) + more


def main():
    key = os.environ.get("ODDSFLOOR_KEY")
    if not key:
        print("Set ODDSFLOOR_KEY to your API key first.")
        return 1
    client = Client(api_key=key)

    try:
        data = client.odds("nfl", markets=["moneyline"])
    except OddsFloorError as e:
        print(f"The API answered {e.status}: {e.message}")
        return 1

    events = sorted(data["events"], key=lambda ev: ev["start"])
    if not events:
        print("No upcoming NFL games on the board right now.")
        return 0

    rows = []
    for event in events:
        game = f'{event["away"]} @ {event["home"]}'
        if event.get("lastGood"):
            game += " (last good copy)"
        start = local_time(event["start"])
        for outcome, side in best_by_side(event).items():
            rows.append([game, start, outcome,
                         american(side["best"]["american"]), book_list(side["books"]), str(side["quotes"])])
            game = start = ""  # print the game once, on its first side

    header = ["Game", "Start", "Side", "Best", "At", "Books"]
    widths = [max(len(r[i]) for r in rows + [header]) for i in range(len(header))]

    def line(cells):
        return "  ".join(c.ljust(w) for c, w in zip(cells, widths)).rstrip()

    print(f"NFL moneyline, {plural(len(events), 'game')}")
    print(line(header))
    print(line(["-" * w for w in widths]))
    for r in rows:
        print(line(r))

    left_out = len(data.get("unavailable") or [])
    if left_out:
        shown = "isn't" if left_out == 1 else "aren't"
        print(f"\n{plural(left_out, 'game')} couldn't be read just now and {shown} shown. Ask again.")
    return 0


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")  # a narrow console code page can't print every name
    sys.exit(main())
