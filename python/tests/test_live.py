"""One smoke test against the real API. Runs only with ODDSFLOOR_KEY set; skipped otherwise.

    ODDSFLOOR_KEY=... python -m pytest tests/test_live.py
"""

from __future__ import annotations

import os

import pytest

from oddsfloor import Client, OddsFloorError

pytestmark = pytest.mark.skipif(not os.environ.get("ODDSFLOOR_KEY"), reason="set ODDSFLOOR_KEY to run the live smoke test")


def test_me_leagues_and_one_small_odds_call():
    client = Client()
    me = client.me()
    assert me["status"] == "active"
    assert isinstance(me["serverNow"], int) and "limits" in me

    leagues = client.leagues()["leagues"]
    if not leagues:
        pytest.skip("no leagues on the board right now")
    for entry in leagues:
        try:
            answer = client.odds(entry["league"], markets="moneyline")
        except OddsFloorError as e:
            if e.status == 403:  # a league that isn't on this key
                continue
            raise
        assert isinstance(answer["events"], list)
        for event in answer["events"]:
            for market in event["markets"]:
                assert market["market"] == "moneyline"
        return
    pytest.skip("none of the leagues on the board is on this key")
