"""injuries_props: injury reports joined to player prop prices on playerId.

GET /v1/feed/injuries, then GET /v1/feed/odds for a few prop markets in the same
league, joined on `playerId`. The docs say an injury's `playerId` is the same `pl_`
id the odds routes carry. Only `pl_` ids are joined: a `pn_` id holds for one game
only. For each injured player with props up, it prints the report and, per market
and main line, how many books quote it and the range of Over and Under prices.

Injuries are an add-on. A key without it gets a 403, and this prints the API's own
message. A key without player props gets no prop prices, so the join comes out empty.

    pip install oddsfloor
    export ODDSFLOOR_KEY=ofk_your_key_here
    python injuries_props.py nba        # nba, nfl or nhl; default nba

Keep your key on your server.
"""
import os
import sys

from oddsfloor import Client, OddsFloorError

# A few prop markets per league, by the names in the docs. Asking for a few markets
# keeps the answer small: a whole league with every market is tens of MB.
PROPS = {
    "nba": ["points", "rebounds", "assists"],
    "nfl": ["passing_yards", "rushing_yards", "receiving_yards", "receiving_receptions"],
    "nhl": ["points", "goals", "shots_onGoal"],
}


def american(n):
    return f"+{n}" if n > 0 else str(n)


def plural(n, word):
    """"1 book", "2 books"."""
    return f"{n} {word}" if n == 1 else f"{n} {word}s"


def price_range(quotes):
    """Like "-125 to -105", from (decimal, american, book) tuples, shortest price first."""
    prices = sorted({(d, a) for d, a, _ in quotes})
    low, high = american(prices[0][1]), american(prices[-1][1])
    return low if low == high else f"{low} to {high}"


def main():
    key = os.environ.get("ODDSFLOOR_KEY")
    if not key:
        print("Set ODDSFLOOR_KEY to your API key first.")
        return 1
    league = sys.argv[1] if len(sys.argv) > 1 else "nba"
    if league not in PROPS:
        print(f"Choose one of: {', '.join(PROPS)}")
        return 1
    client = Client(api_key=key)

    try:
        reports = client.injuries(league=league)
    except OddsFloorError as e:
        if e.status == 403:
            print(f"This key doesn't include injuries, an add-on. The API said: {e.message}")
        else:
            print(f"The API answered {e.status}: {e.message}")
        return 1

    injured = {r["playerId"]: r for r in reports["injuries"] if (r.get("playerId") or "").startswith("pl_")}
    if not injured:
        print(f"No {league} injury reports with a roster id right now.")
        return 0

    try:
        data = client.odds(league, markets=PROPS[league])
    except OddsFloorError as e:
        print(f"The API answered {e.status}: {e.message}")
        return 1

    # playerId -> {"games": {"Away @ Home"}, "lines": {(market, line): {outcome: [(decimal, american, book)]}}}
    found = {}
    for event in data["events"]:
        game = f'{event["away"]} @ {event["home"]}'
        for market in event["markets"]:
            for entry in market["books"]:
                for p in entry["prices"]:
                    if p.get("playerId") not in injured or p["alt"]:
                        continue  # not an injured player, or not the book's main line
                    player = found.setdefault(p["playerId"], {"games": set(), "lines": {}})
                    player["games"].add(game)
                    sides = player["lines"].setdefault((market["market"], p["line"]), {})
                    sides.setdefault(p["outcome"], []).append((p["decimal"], p["american"], entry["book"]))

    print(f"{league}: {plural(len(injured), 'injury report')}, {len(found)} of those players with prop prices up "
          f"({', '.join(PROPS[league])})\n")
    if not found:
        print("No prop prices matched an injured player. A key without player props gets none.")
        return 0

    for pid in sorted(found, key=lambda pid: injured[pid]["player"]):
        r, player = injured[pid], found[pid]
        what = (r.get("injury") or {}).get("type")
        back = f", return {r['returnDate']}" if r.get("returnDate") else ""
        print(f"{r['player']} ({r['team']}): {r.get('statusText') or r['status']}{', ' + what if what else ''}{back}")
        for game in sorted(player["games"]):
            print(f"  {game}")
        for (market, line), sides in sorted(player["lines"].items(), key=lambda kv: (kv[0][0], kv[0][1] or 0)):
            books = {book for quotes in sides.values() for _, _, book in quotes}
            line_text = "" if line is None else f" {line:g}"
            parts = "   ".join(f"{outcome} {price_range(quotes)}" for outcome, quotes in sorted(sides.items()))
            print(f"  {market}{line_text}  {plural(len(books), 'book')}   {parts}")
        print()

    left = len(injured) - len(found)
    if left:
        have = "has" if left == 1 else "have"
        print(f"{plural(left, 'more injured player')} {have} no prices in these markets right now.")
    return 0


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")  # a narrow console code page can't print every name
    sys.exit(main())
