"""The `since` helper: since=0 first, then the version it got, back to 0 after a null."""

from __future__ import annotations

import pytest

import oddsfloor.poller as poller_module
from oddsfloor import Board, OddsFloorError

from . import docs_frames as docs

BASE = "https://api.oddsfloor.com/v1/feed/odds?league=nfl&stamps=1&since="


def test_since_starts_at_0_then_sends_back_each_version(client, opener):
    opener.answer({**docs.odds_body(), "version": "lx9k2a7f.1z3k", "full": True})
    opener.answer(docs.odds_changes())  # version lx9k2a7f.1z41
    # "When we can't answer by what changed, you get the full league with "version": null"
    opener.answer({**docs.odds_body(), "version": None, "full": True})
    opener.answer({**docs.odds_body(), "version": "lx9k2a7f.2000", "full": True})

    poller = client.odds_changes("nfl", stamps=True)
    for _ in range(4):
        poller.poll()
    assert opener.urls == [
        BASE + "0",
        BASE + "lx9k2a7f.1z3k",
        BASE + "lx9k2a7f.1z41",
        BASE + "0",  # "Ask with `since=0` next time."
    ]
    assert poller.version == "lx9k2a7f.2000"


def test_every_other_param_stays_the_same(client, opener):
    # The docs: "Keep every other param the same from one ask to the next." A list changed
    # by the caller after the poller was made doesn't leak into the next ask.
    markets = ["spread", "moneyline"]
    poller = client.odds_changes(["nfl", "ncaaf"], markets=markets, books=("draftkings",), names=True)
    opener.answer({"version": "v1", "full": True, "events": []})
    opener.answer({"version": "v2", "full": False, "prices": [], "removed": []})
    poller.poll()
    markets.append("total")
    poller.poll()
    common = "https://api.oddsfloor.com/v1/feed/odds?league=nfl,ncaaf&markets=spread,moneyline&books=draftkings&names=1&since="
    assert opener.urls == [common + "0", common + "v1"]


def test_extra_params_are_kept_from_one_ask_to_the_next(client, opener):
    extra = {"addedLater": "x"}
    poller = client.odds_changes("nba", extra=extra)
    opener.answer({"version": "v1", "full": True, "events": []})
    opener.answer({"version": "v2", "full": False, "prices": [], "removed": []})
    poller.poll()
    extra["addedLater"] = "changed"  # the caller's dict changing doesn't change the asks
    poller.poll()
    common = "https://api.oddsfloor.com/v1/feed/odds?league=nba&since="
    assert opener.urls == [common + "0&addedLater=x", common + "v1&addedLater=x"]


def test_iterating_asks_every_interval_and_feeds_a_board(client, opener, monkeypatch):
    now = [100.0]
    slept = []
    monkeypatch.setattr(poller_module.time, "monotonic", lambda: now[0])

    def sleep(seconds):
        slept.append(seconds)
        now[0] += seconds

    monkeypatch.setattr(poller_module.time, "sleep", sleep)
    opener.answer({**docs.odds_body(), "version": "v1", "full": True})
    opener.answer(docs.odds_changes())

    board = Board(channel="odds")
    answers = client.odds_changes("nba", interval=2.0)
    for n, answer in enumerate(answers):
        board.apply_answer(answer)
        now[0] += 0.5  # the caller's own work counts toward the interval
        if n == 1:
            break
    assert slept == [1.5]
    assert board.price(event=docs.EVENT, market="moneyline", book="draftkings", outcome="Philadelphia 76ers")["american"] == -230


def test_an_error_ends_the_loop_and_the_version_is_kept(client, opener, monkeypatch):
    monkeypatch.setattr(poller_module.time, "sleep", lambda s: None)
    opener.answer({"version": "v1", "full": True, "events": []})
    opener.answer({"error": "the feed couldn't be read this moment"}, status=503)
    opener.answer({"version": "v2", "full": False, "prices": [], "removed": []})

    poller = client.odds_changes("nba")
    seen = []
    with pytest.raises(OddsFloorError) as caught:
        for answer in poller:
            seen.append(answer["version"])
    assert caught.value.status == 503 and seen == ["v1"]
    assert poller.version == "v1"
    assert next(iter(poller))["version"] == "v2"  # picks up where it was
    assert opener.urls[-1].endswith("since=v1")
