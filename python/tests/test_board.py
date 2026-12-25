"""The Board against the docs' own bodies and frames (see docs_frames.py)."""

from __future__ import annotations

from typing import Any, Dict, Type

import pytest

from oddsfloor import Board

from . import docs_frames as docs
from .docs_frames import EVENT, GONE, NEW

ML = dict(event=EVENT, market="moneyline", book="draftkings")


def loaded(board_cls: Type[Board] = Board) -> Board:
    board = board_cls()
    assert board.apply(docs.odds_snapshot_frame())
    return board


# ---- odds: the docs' snapshot, then the docs' changes ---------------------------------------


def test_the_docs_snapshot_loads_every_price_and_game():
    board = loaded()
    assert board.sub == "odds|nba|*|*" and board.channel == "odds"
    assert [g["id"] for g in board.games()] == [EVENT, GONE]
    assert "markets" not in board.games()[0]  # prices live in the flat store, not nested
    assert len(board.prices()) == 2 + 4 + 1 + 1
    phi = board.price(**ML, outcome="Philadelphia 76ers")
    assert phi["american"] == -225 and phi["decimal"] == 1.444
    # A flat price is the docs' changes-frame shape: where it sits, then its own fields.
    assert list(phi)[:4] == ["event", "market", "book", "outcome"]
    maxey = board.price(event=EVENT, market="points", player="Tyrese Maxey", outcome="Over")
    assert maxey["line"] == 27.5 and maxey["playerId"] == "pl_Qm4vT8rLx2Ka"
    assert board.meta["count"] == 2 and board.server_now == 1796101800000


def test_the_docs_changes_frame_moves_removes_drops_and_adds():
    board = loaded()
    assert board.apply(docs.odds_changes_frame())
    # The moved price: DraftKings' 76ers moneyline, -225 to -230.
    phi = board.price(**ML, outcome="Philadelphia 76ers")
    assert (phi["american"], phi["decimal"], phi["readAt"]) == (-230, 1.435, "2026-12-01T04:34:10.002Z")
    assert board.price(**ML, outcome="Memphis Grizzlies")["american"] == 175  # untouched
    # The removal: FanDuel's Memphis +6.5 alternate, and only it.
    spread = dict(event=EVENT, market="spread", book="fanduel")
    assert board.price(**spread, outcome="Memphis Grizzlies", line=6.5, alt=True) is None
    assert board.price(**spread, outcome="Memphis Grizzlies", line=5.5, alt=False)["american"] == -110
    assert len(board.prices(**spread)) == 3
    # events.removed took the game and every price it had; events.added brought a game.
    assert [g["id"] for g in board.games()] == [EVENT, NEW]
    assert board.prices(event=GONE) == []
    assert board.server_now == 1796101801000


def test_rest_since_answers_build_the_same_copy_as_the_socket():
    by_socket = loaded()
    by_socket.apply(docs.odds_changes_frame())

    by_rest = Board(channel="odds")
    full = {**docs.odds_body(), "version": "lx9k2a7f.1z3k", "full": True}
    by_rest.apply_answer(full)
    by_rest.apply_answer(docs.odds_changes())
    assert by_rest.prices() == by_socket.prices()
    assert by_rest.games() == by_socket.games()


def test_a_version_null_answer_replaces_the_copy():
    board = Board(channel="odds")
    board.apply_answer({**docs.odds_body(), "version": "v1", "full": True})
    board.apply_answer({"serverNow": 2, "count": 0, "events": [], "version": None})
    assert board.games() == [] and board.prices() == []


def test_a_changes_answer_needs_a_full_one_first():
    with pytest.raises(ValueError):
        Board(channel="odds").apply_answer(docs.odds_changes())


# ---- the apply order the docs give. Each check passes on the real Board and fails on a
# Board that applies prices first (test_a_broken_order_is_caught, below). ------------------


def check_game_in_both_lists(board_cls: Type[Board]) -> None:
    # The docs: "A game can be in both lists when it left and came back, or when we send it
    # whole again [...]: the order above drops what you held of it and takes it again from
    # `prices`."
    board = loaded(board_cls)
    sent_again = [
        {**ML, "outcome": "Philadelphia 76ers", "player": None, "bookPlayer": None, "playerId": None,
         "line": None, "alt": False, "american": -240, "decimal": 1.417, "readAt": "2026-12-01T04:40:00.000Z"},
        {**ML, "outcome": "Memphis Grizzlies", "player": None, "bookPlayer": None, "playerId": None,
         "line": None, "alt": False, "american": 190, "decimal": 2.9, "readAt": "2026-12-01T04:40:00.000Z"},
    ]
    game = {k: v for k, v in docs.odds_body()["events"][0].items() if k != "markets"}
    board.apply({
        "type": "changes", "sub": "odds|nba|*|*", "serverNow": 1796101802000,
        "prices": sent_again, "removed": [],
        "events": {"added": [game], "removed": [EVENT]},
    })
    held = board.prices(event=EVENT)
    assert [p["american"] for p in held] == [-240, 190], "the game's prices should be the ones sent again"
    assert [g["id"] for g in board.games()].count(EVENT) == 1


def check_price_in_both_lists(board_cls: Type[Board]) -> None:
    # The docs: "**Apply `removed` before `prices`** in every `changes` frame." A price named
    # in both is held at the end, at its number in `prices`.
    board = loaded(board_cls)
    key = {**ML, "outcome": "Philadelphia 76ers", "player": None, "bookPlayer": None, "playerId": None,
           "line": None, "alt": False}
    board.apply({
        "type": "changes", "sub": "odds|nba|*|*", "serverNow": 1796101802000,
        "removed": [key],
        "prices": [{**key, "american": -250, "decimal": 1.4, "readAt": "2026-12-01T04:41:00.000Z"}],
    })
    phi = board.price(**ML, outcome="Philadelphia 76ers")
    assert phi is not None and phi["american"] == -250, "a price in removed and prices should end held"


def test_a_game_in_both_lists_is_taken_again_from_prices():
    check_game_in_both_lists(Board)


def test_a_price_in_both_lists_ends_held():
    check_price_in_both_lists(Board)


class PricesFirstBoard(Board):
    """The mistake the docs warn about: prices applied before the removals."""

    def apply_changes(self, changes: Dict[str, Any]) -> None:  # type: ignore[override]
        events = changes.get("events") or {}
        for entry in changes.get("prices") or []:
            self._put_price(entry)
        for event_id in events.get("removed") or []:
            self._drop_game(event_id)
        for entry in changes.get("removed") or []:
            self._drop_price(entry)
        for event in events.get("added") or []:
            self._games[event["id"]] = dict(event)


@pytest.mark.parametrize("check", [check_game_in_both_lists, check_price_in_both_lists])
def test_a_broken_order_is_caught(check):
    # Proof the two checks above can fail: on a Board that applies prices first, each one
    # must go red. If this test ever fails, those checks stopped testing the order.
    with pytest.raises(AssertionError):
        check(PricesFirstBoard)


# ---- the rest of the docs' rules ------------------------------------------------------------


def test_a_game_sent_again_on_its_own_is_replaced_and_keeps_its_prices():
    # The docs: "a game you already hold can come here again on its own: its start time or
    # its names changed. Replace the game, keep its prices."
    board = loaded()
    before = len(board.prices(event=EVENT))
    moved = {k: v for k, v in docs.odds_body()["events"][0].items() if k != "markets"}
    moved["start"] = "2026-12-02T00:40:00.000Z"
    board.apply({"type": "changes", "sub": "odds|nba|*|*", "prices": [], "removed": [], "events": {"added": [moved]}})
    assert board.games(id=EVENT)[0]["start"] == "2026-12-02T00:40:00.000Z"
    assert len(board.prices(event=EVENT)) == before


def test_a_removal_of_a_price_never_held_is_ignored():
    # The docs: a merged frame "can name a price in `removed` that you never saw [...]: ignore it."
    board = loaded()
    before = board.prices()
    board.apply({"type": "changes", "sub": "odds|nba|*|*", "prices": [], "removed": [
        {**ML, "outcome": "Nobody", "player": None, "bookPlayer": None, "playerId": None, "line": None, "alt": False},
    ]})
    assert board.prices() == before


def test_bookplayer_is_part_of_the_key():
    # The docs: "one book can print one player two ways at one line [...] and those are two
    # prices with the same `player`."
    board = loaded()
    base = {"event": EVENT, "market": "points", "book": "fanduel", "outcome": "Over", "player": "Tyrese Maxey",
            "playerId": "pl_Qm4vT8rLx2Ka", "line": 27.5, "alt": False, "readAt": "2026-12-01T05:02:00.000Z"}
    board.apply({"type": "changes", "sub": "odds|nba|*|*", "removed": [], "prices": [
        {**base, "bookPlayer": "T. Maxey", "american": -120, "decimal": 1.833},
    ]})
    found = board.prices(event=EVENT, market="points", player="Tyrese Maxey", line=27.5)
    assert sorted(p["bookPlayer"] for p in found) == ["T. Maxey", "Tyrese Maxey"]
    with pytest.raises(LookupError):
        board.price(event=EVENT, market="points", player="Tyrese Maxey", line=27.5)
    assert board.price(event=EVENT, market="points", player="Tyrese Maxey", bookPlayer="T. Maxey")["american"] == -120


def _maxey_without_bookplayer() -> Board:
    board = Board(channel="odds")
    body = docs.odds_body()
    maxey = body["events"][0]["markets"][2]["books"][0]["prices"][0]
    del maxey["bookPlayer"]
    board.apply_answer({**body, "version": "v1", "full": True})
    return board


POINTS = {"event": EVENT, "market": "points", "book": "fanduel"}
MAXEY = {**POINTS, "outcome": "Over", "player": "Tyrese Maxey", "bookPlayer": "Tyrese Maxey",
         "playerId": "pl_Qm4vT8rLx2Ka", "line": 27.5, "alt": False}


def test_a_missing_bookplayer_counts_as_player():
    # The docs' `since` section: a price's identity holds "`bookPlayer` where it differs from
    # `player`". So a price sent without `bookPlayer` and one with `bookPlayer` equal to
    # `player` are one price, for a move and for a removal.
    board = _maxey_without_bookplayer()
    assert board.price(**{k: v for k, v in MAXEY.items() if k != "playerId"})["american"] == -114
    board.apply_answer({"version": "v2", "full": False, "removed": [], "prices": [
        {**MAXEY, "american": -120, "decimal": 1.833, "readAt": "2026-12-01T05:02:00.000Z"}]})
    assert [p["american"] for p in board.prices(**POINTS)] == [-120]

    board = _maxey_without_bookplayer()
    board.apply_answer({"version": "v2", "full": False, "prices": [], "removed": [MAXEY]})
    assert board.prices(**POINTS) == []

    # The other way round: held with `bookPlayer`, removed without it.
    board = loaded()
    board.apply({"type": "changes", "sub": "odds|nba|*|*", "prices": [],
                 "removed": [{k: v for k, v in MAXEY.items() if k != "bookPlayer"}]})
    assert board.prices(**POINTS) == []


def test_a_new_player_id_replaces_the_price():
    # The docs: "A price whose `playerId` changes with nothing else moving is sent again in
    # `prices`." `playerId` isn't in the key, so it's the same price.
    board = loaded()
    maxey = dict(board.price(event=EVENT, market="points", player="Tyrese Maxey"))
    board.apply({"type": "changes", "sub": "odds|nba|*|*", "removed": [], "prices": [{**maxey, "playerId": "pl_new"}]})
    found = board.prices(event=EVENT, market="points")
    assert len(found) == 1 and found[0]["playerId"] == "pl_new"


def test_a_player_renamed_comes_out_and_in():
    # The docs: "A player whose standard name changes comes as a removal and an addition in
    # one frame".
    board = loaded()
    old = dict(board.price(event=EVENT, market="points", player="Tyrese Maxey"))
    renamed = {**old, "player": "Tyrese Maxey Jr."}
    board.apply({"type": "changes", "sub": "odds|nba|*|*", "removed": [old], "prices": [renamed]})
    assert [p["player"] for p in board.prices(event=EVENT, market="points")] == ["Tyrese Maxey Jr."]


def test_an_ambiguous_line_asks_for_more():
    board = loaded()
    with pytest.raises(LookupError):
        board.price(event=EVENT, market="spread", book="fanduel", outcome="Memphis Grizzlies")
    assert board.price(event=EVENT, market="spread", book="fanduel", outcome="Memphis Grizzlies", alt=False)["line"] == 5.5


def test_fields_we_dont_know_are_kept():
    frame = docs.odds_snapshot_frame()
    event = frame["data"]["events"][0]
    event["addedLater"] = "kept"
    event["markets"][0]["books"][0]["prices"][0]["alsoLater"] = {"x": 1}
    board = Board()
    board.apply(frame)
    assert board.games(id=EVENT)[0]["addedLater"] == "kept"
    assert board.price(**ML, outcome="Philadelphia 76ers")["alsoLater"] == {"x": 1}


# ---- which frames a Board takes ------------------------------------------------------------


def test_only_snapshot_and_changes_for_its_own_sub_are_applied():
    board = Board()
    for frame in ({"type": "hello", "serverNow": 1}, {"type": "subscribed", "sub": "odds|nba|*|*"}, {"type": "pong"}):
        assert not board.apply(frame)
    # A changes frame before any snapshot can't build a copy: ignored.
    assert not board.apply(docs.odds_changes_frame())
    assert board.apply(docs.odds_snapshot_frame())
    assert not board.apply(docs.odds_changes_frame(sub="odds|nhl|*|*"))
    assert not board.apply(docs.odds_snapshot_frame(sub="odds|nhl|*|*"))
    assert board.price(**ML, outcome="Philadelphia 76ers")["american"] == -225


def test_a_board_bound_up_front_waits_for_its_sub():
    board = Board("odds|nba|moneyline,spread,total|*")
    assert not board.apply(docs.odds_snapshot_frame(sub="odds|nba|*|*"))
    assert board.apply(docs.odds_snapshot_frame(sub="odds|nba|moneyline,spread,total|*"))


def test_another_snapshot_replaces_the_copy():
    # The docs: "If another ever comes for the same `sub`, replace your copy with it."
    board = loaded()
    board.apply(docs.odds_changes_frame())
    board.apply({"type": "snapshot", "sub": "odds|nba|*|*", "serverNow": 3, "data": {"count": 0, "events": []}})
    assert board.games() == [] and board.prices() == [] and board.server_now == 3


# ---- live --------------------------------------------------------------------------------------

LIVE_SUB = "live|nba|*|*"
KINGS = dict(book="bet365", league="nba", home="Sacramento Kings", away="New Orleans Pelicans",
             start="2026-12-01T03:10:00.000Z")


def live_board() -> Board:
    board = Board()
    assert board.apply({"type": "snapshot", "sub": LIVE_SUB, "serverNow": 1796101800000, "data": docs.live_body()})
    return board


def test_live_snapshot_keeps_one_game_per_book():
    board = live_board()
    assert board.channel == "live"
    (game,) = board.games(event="ev_8sKq2LwPzT4mXv1R")
    assert game["ageMs"] == 480 and "prices" not in game
    price = board.price(**KINGS, market="moneyline", outcome="Sacramento Kings")
    assert price["american"] == -140 and price["event"] == "ev_8sKq2LwPzT4mXv1R"
    assert price["readAt"] == "2026-12-01T05:09:59.519Z"  # the price's own, not the game's


def test_live_changes_and_scores():
    # Live changes per the docs' table: prices carry `book, league, event, home, away, start,
    # market, outcome, player, bookPlayer, playerId, line, american, decimal, readAt`;
    # removed the same without the price; `scores` for games whose score changed or that
    # just appeared.
    board = live_board()
    where = {**KINGS, "event": "ev_8sKq2LwPzT4mXv1R"}
    nulls = {"player": None, "bookPlayer": None, "playerId": None}
    board.apply({
        "type": "changes", "sub": LIVE_SUB, "serverNow": 1796101805000,
        "removed": [{**where, "market": "moneyline", "outcome": "Sacramento Kings", **nulls, "line": None}],
        "prices": [
            {**where, "market": "total", "outcome": "Over", **nulls, "line": 231.5, "american": -115, "decimal": 1.87,
             "readAt": "2026-12-01T05:10:04.000Z"},
            {"book": "fanduel", "league": "nba", "event": "ev_8sKq2LwPzT4mXv1R", "home": "Sacramento Kings",
             "away": "New Orleans Pelicans", "start": "2026-12-01T03:10:30.000Z", "market": "moneyline",
             "outcome": "Sacramento Kings", **nulls, "line": None, "american": -150, "decimal": 1.667,
             "readAt": "2026-12-01T05:10:04.100Z"},
        ],
        "scores": [{**where, "score": {"home": 54, "away": 49}}],
    })
    assert board.price(**KINGS, market="moneyline", outcome="Sacramento Kings") is None
    assert board.price(**KINGS, market="total", outcome="Over")["line"] == 231.5
    games = board.games(event="ev_8sKq2LwPzT4mXv1R")
    assert [g["book"] for g in games] == ["bet365", "fanduel"]  # FanDuel's game came with its price
    assert games[0]["score"] == {"home": 54, "away": 49}
    # The docs: `score` "is `null` when the book gives none".
    board.apply({"type": "changes", "sub": LIVE_SUB, "prices": [], "removed": [],
                 "scores": [{**where, "book": "betmgm", "score": None}]})
    assert board.games(book="betmgm")[0]["score"] is None


# ---- depth -------------------------------------------------------------------------------------

DEPTH_SUB = "depth|nba|moneyline|*"
LADDER = dict(event=EVENT, book="novig", market="moneyline", outcome="Philadelphia 76ers")


def test_depth_ladders_load_and_are_replaced_whole():
    board = Board()
    board.apply({"type": "snapshot", "sub": DEPTH_SUB, "serverNow": 1796101800000, "data": docs.depth_league_body()})
    ladder = board.price(**LADDER)
    assert ladder["totalDollars"] == 19314.62 and len(ladder["levels"]) == 2
    assert board.meta["feeds"]["novig"]["ageMs"] == 2043
    # The docs: depth changes send "a whole ladder"; removed names it without the levels.
    nulls = {"player": None, "bookPlayer": None, "playerId": None, "line": None}
    board.apply({"type": "changes", "sub": DEPTH_SUB, "removed": [], "prices": [
        {**LADDER, **nulls, "readAt": "2026-12-01T05:10:30.000Z", "totalDollars": 500.0,
         "levels": [{"american": -185, "decimal": 1.54054054, "dollars": 500.0, "orders": 1, "largest": 500.0}]},
    ]})
    assert board.price(**LADDER)["levels"][0]["american"] == -185
    board.apply({"type": "changes", "sub": DEPTH_SUB, "prices": [], "removed": [{**LADDER, **nulls}]})
    assert board.prices() == []
