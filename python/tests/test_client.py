"""The REST client: the exact URL, query and headers each method sends, gzip, errors."""

from __future__ import annotations

import gzip
import http.server
import json
import socket
import threading
import urllib.error

import pytest

import oddsfloor.client as client_module
from oddsfloor import Client, OddsFloorError

from .conftest import FAKE_KEY, headers

BASE = "https://api.oddsfloor.com"

# Every route with every param the docs give it, and the URL it must become. Lists are
# joined with commas, the flags the docs take as `1` go as `1`.
ROUTES = [
    (lambda c: c.me(), "/v1/feed/me"),
    (lambda c: c.books(), "/v1/feed/books"),
    (lambda c: c.leagues(), "/v1/feed/leagues"),
    (lambda c: c.events(), "/v1/feed/events"),
    (lambda c: c.events(["nba", "nhl"], status="upcoming"), "/v1/feed/events?league=nba,nhl&status=upcoming"),
    (
        lambda c: c.odds(
            "nba",
            markets=["moneyline", "spread", "total"],
            books="draftkings,fanduel,pinnacle",
            stamps=True,
            names=True,
            links=True,
            state="pa",
            since=0,
        ),
        "/v1/feed/odds?league=nba&markets=moneyline,spread,total&books=draftkings,fanduel,pinnacle"
        "&stamps=1&names=1&links=1&state=pa&since=0",
    ),
    # The docs' own two `since` examples, byte for byte.
    (lambda c: c.odds("nfl", stamps=True, since=0), "/v1/feed/odds?league=nfl&stamps=1&since=0"),
    (lambda c: c.odds("nfl", stamps=True, since="lx9k2a7f.1z3k"), "/v1/feed/odds?league=nfl&stamps=1&since=lx9k2a7f.1z3k"),
    (lambda c: c.odds(["nfl", "ncaaf"]), "/v1/feed/odds?league=nfl,ncaaf"),
    # A `+` in a market name must reach the server as a `+`, not as a space.
    (lambda c: c.odds("nba", markets="points+rebounds+assists"), "/v1/feed/odds?league=nba&markets=points%2Brebounds%2Bassists"),
    (
        lambda c: c.event_odds("ev_rJFfJLTKdTwq61rm", markets="moneyline", books=["fanduel"], stamps=True, names=True, state="pa"),
        "/v1/feed/odds/ev_rJFfJLTKdTwq61rm?markets=moneyline&books=fanduel&stamps=1&names=1&state=pa",
    ),
    (
        lambda c: c.history("ev_rJFfJLTKdTwq61rm", markets="spread", books="pinnacle", limit=20000),
        "/v1/feed/history/ev_rJFfJLTKdTwq61rm?markets=spread&books=pinnacle&limit=20000",
    ),
    (lambda c: c.live(), "/v1/feed/live"),
    (
        lambda c: c.live("nba", books=["draftkings", "fanduel"], markets="moneyline,total", stamps=True, links=True, state="pa"),
        "/v1/feed/live?league=nba&books=draftkings,fanduel&markets=moneyline,total&stamps=1&links=1&state=pa",
    ),
    (
        lambda c: c.scores("nba,ncaab", event_id=["ev_8sKq2LwPzT4mXv1R", "ev_rJFfJLTKdTwq61rm"]),
        "/v1/feed/scores?league=nba,ncaab&eventId=ev_8sKq2LwPzT4mXv1R,ev_rJFfJLTKdTwq61rm",
    ),
    (lambda c: c.injuries(["nba", "nfl"], team="Atlanta Hawks"), "/v1/feed/injuries?league=nba,nfl&team=Atlanta%20Hawks"),
    (
        lambda c: c.depth("nba", markets=["moneyline", "spread", "total"], books=["novig", "prophetx", "kalshi"]),
        "/v1/feed/depth?league=nba&markets=moneyline,spread,total&books=novig,prophetx,kalshi",
    ),
    (lambda c: c.depth(event_id="ev_rJFfJLTKdTwq61rm", markets="moneyline"), "/v1/feed/depth/ev_rJFfJLTKdTwq61rm?markets=moneyline"),
    (lambda c: c.uptime(), "/v1/feed/uptime"),
    (lambda c: c.uptime(books=["pinnacle", "draftkings"]), "/v1/feed/uptime?books=pinnacle,draftkings"),
]


@pytest.mark.parametrize("call, path", ROUTES, ids=[p for _, p in ROUTES])
def test_each_route_sends_the_exact_url(client, opener, call, path):
    opener.answer({"serverNow": 1796101800000})
    call(client)
    assert opener.urls == [BASE + path]


def test_unset_and_false_params_are_left_out(client, opener):
    opener.answer({})
    client.odds("nba", markets=None, books=None, stamps=False, names=None, links=False, state=None)
    assert opener.urls == [BASE + "/v1/feed/odds?league=nba"]


def test_headers_key_gzip_and_get(client, opener):
    opener.answer({})
    client.me()
    request, timeout = opener.requests[0]
    assert request.get_method() == "GET"
    assert request.get_header("X-api-key") == FAKE_KEY
    assert request.get_header("Accept-encoding") == "gzip"
    assert request.get_header("User-agent").startswith("oddsfloor-python/")
    assert timeout == 30


def test_a_gzipped_body_is_decoded(client, opener):
    body = {"serverNow": 1796101800000, "books": [{"key": "888sport", "name": "888sport"}]}
    opener.answer(body, gzipped=True)
    assert client.books() == body


def test_a_plain_body_is_read_too(client, opener):
    opener.answer({"serverNow": 1, "leagues": []}, gzipped=False)
    assert client.leagues() == {"serverNow": 1, "leagues": []}


def test_the_answer_comes_back_untouched(client, opener):
    # Fields this version doesn't know about must reach the caller.
    body = {"serverNow": 1, "events": [{"id": "ev_x", "aFieldAddedLater": {"nested": [1, 2]}}]}
    opener.answer(body)
    assert client.events() == body


@pytest.mark.parametrize(
    "status, message",
    [
        (400, "league is required"),
        (401, "this key is past its end date"),
        (403, "live prices aren't on this key"),
        (404, "no such event"),
        (405, "GET only"),
        (409, "this game has started: use /v1/feed/live"),
        (503, "the feed couldn't be read this moment"),
    ],
)
def test_errors_carry_status_message_and_body(client, opener, status, message):
    body = {"error": message}
    opener.answer(body, status=status)
    with pytest.raises(OddsFloorError) as caught:
        client.event_odds("ev_rJFfJLTKdTwq61rm")
    error = caught.value
    assert error.status == status
    assert error.message == message
    assert json.loads(error.body) == body
    assert str(error) == f"{status}: {message}"
    assert len(opener.requests) == 1  # nothing but a 429 is ever asked again


def test_an_error_without_a_sentence_says_what_the_docs_say(client, opener):
    opener.answer(b"<html>bad gateway</html>", status=409, gzipped=False)
    with pytest.raises(OddsFloorError) as caught:
        client.event_odds("ev_x")
    assert caught.value.status == 409
    assert "started" in caught.value.message
    assert caught.value.body == "<html>bad gateway</html>"


def test_429_waits_retry_after_once_then_asks_again(client, opener, monkeypatch):
    slept = []
    monkeypatch.setattr(client_module.time, "sleep", slept.append)
    opener.answer({"error": "over your per-minute limit"}, status=429, extra_headers={"Retry-After": "7"})
    opener.answer({"serverNow": 1, "leagues": []})
    assert client.leagues() == {"serverNow": 1, "leagues": []}
    assert slept == [7.0]
    assert len(opener.requests) == 2


def test_a_second_429_is_raised_with_retry_after(client, opener, monkeypatch):
    slept = []
    monkeypatch.setattr(client_module.time, "sleep", slept.append)
    for _ in range(2):
        opener.answer({"error": "over your per-minute limit"}, status=429, extra_headers={"Retry-After": "3"})
    with pytest.raises(OddsFloorError) as caught:
        client.leagues()
    assert caught.value.status == 429
    assert caught.value.retry_after == 3.0
    assert slept == [3.0]


def test_429_without_retry_after_is_raised_at_once(client, opener, monkeypatch):
    slept = []
    monkeypatch.setattr(client_module.time, "sleep", slept.append)
    opener.answer({"error": "over your per-minute limit"}, status=429)
    with pytest.raises(OddsFloorError) as caught:
        client.leagues()
    assert caught.value.status == 429 and caught.value.retry_after is None
    assert slept == [] and len(opener.requests) == 1


def test_retry_after_never_waits_past_the_minute(client, opener, monkeypatch):
    slept = []
    monkeypatch.setattr(client_module.time, "sleep", slept.append)
    opener.answer({"error": "slow down"}, status=429, extra_headers={"Retry-After": "3600"})
    opener.answer({})
    client.me()
    assert slept == [60.0]


def test_no_answer_is_an_oddsfloor_error_without_status(client, opener):
    opener.fail(urllib.error.URLError("connection refused"))
    with pytest.raises(OddsFloorError) as caught:
        client.me()
    assert caught.value.status is None
    assert "connection refused" in caught.value.message
    assert isinstance(caught.value.__cause__, urllib.error.URLError)


def test_a_timeout_is_an_oddsfloor_error_with_its_cause(client, opener):
    opener.fail(socket.timeout("timed out"))
    with pytest.raises(OddsFloorError) as caught:
        client.me()
    assert caught.value.status is None
    assert isinstance(caught.value.__cause__, OSError)


def test_no_key_is_a_clear_error_at_construction(monkeypatch):
    monkeypatch.delenv("ODDSFLOOR_KEY", raising=False)
    with pytest.raises(OddsFloorError) as caught:
        Client()
    assert "ODDSFLOOR_KEY" in str(caught.value)


def test_the_key_falls_back_to_the_environment(monkeypatch, opener):
    monkeypatch.setenv("ODDSFLOOR_KEY", FAKE_KEY + "\n")
    c = Client()
    c._opener = opener
    opener.answer({})
    c.me()
    assert opener.requests[0][0].get_header("X-api-key") == FAKE_KEY


def test_the_key_never_shows_in_repr():
    assert FAKE_KEY not in repr(Client(api_key=FAKE_KEY))


def test_base_url_and_timeout_can_be_changed(opener):
    c = Client(api_key=FAKE_KEY, base_url="http://127.0.0.1:8080/", timeout=5)
    c._opener = opener
    opener.answer({})
    c.me()
    assert opener.urls == ["http://127.0.0.1:8080/v1/feed/me"]
    assert opener.requests[0][1] == 5


def test_event_ids_are_escaped_in_the_path(client, opener):
    opener.answer({})
    client.history("ev/../me")
    assert opener.urls == [BASE + "/v1/feed/history/ev%2F..%2Fme"]


def test_depth_needs_a_league_or_an_event(client):
    with pytest.raises(ValueError):
        client.depth()
    with pytest.raises(ValueError):
        client.depth("nba", event_id="ev_x")


def test_required_and_empty_args_are_refused_before_any_request(client, opener):
    with pytest.raises(ValueError):
        client.odds(None)  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        client.odds("nba", books=[])
    with pytest.raises(ValueError):
        client.event_odds("")
    assert opener.requests == []


def test_the_socket_url_follows_the_base_url():
    assert client_module._ws_url("https://api.oddsfloor.com") == "wss://api.oddsfloor.com/v1/feed/ws"
    assert client_module._ws_url("http://127.0.0.1:8080") == "ws://127.0.0.1:8080/v1/feed/ws"


# ---- once through the real urllib, against a server on this machine -------------------


class _Handler(http.server.BaseHTTPRequestHandler):
    seen = []

    def do_GET(self):  # noqa: N802 (the name http.server calls)
        _Handler.seen.append((self.path, self.headers))  # case-insensitive, as HTTP is
        if self.path.startswith("/v1/feed/me"):
            self._send(200, {"serverNow": 1796101800000, "status": "active"})
        elif self.path.startswith("/v1/feed/books"):
            # A redirect to anywhere: the client must not follow it with the key.
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:1/elsewhere")
            self.end_headers()
        else:
            self._send(404, {"error": "no such route"})

    def _send(self, status, body):
        raw = gzip.compress(json.dumps(body).encode())
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *args):
        pass


@pytest.fixture
def local_server():
    server = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    _Handler.seen = []
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


def test_through_real_urllib(local_server):
    c = Client(api_key=FAKE_KEY, base_url=local_server, timeout=5)
    assert c.me() == {"serverNow": 1796101800000, "status": "active"}
    path, sent = _Handler.seen[0]
    assert path == "/v1/feed/me"
    assert sent.get("x-api-key") == FAKE_KEY
    assert sent.get("accept-encoding") == "gzip"

    with pytest.raises(OddsFloorError) as caught:
        c.history("ev_nope")
    assert caught.value.status == 404 and caught.value.message == "no such route"

    with pytest.raises(OddsFloorError) as caught:
        c.books()
    assert caught.value.status == 302
    assert "http://127.0.0.1:1/elsewhere" in caught.value.message
    assert [p for p, _ in _Handler.seen] == ["/v1/feed/me", "/v1/feed/history/ev_nope", "/v1/feed/books"]


def test_a_redirect_through_real_urllib_never_reaches_the_other_host():
    # The review's probe: the API answers 302 to a second host. The key must never get there.
    reached = []

    class Other(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            reached.append(self.headers.get("x-api-key"))
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    other = http.server.HTTPServer(("127.0.0.1", 0), Other)
    threading.Thread(target=other.serve_forever, daemon=True).start()
    where = f"http://127.0.0.1:{other.server_address[1]}/collect"

    class Redirect(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            self.send_response(307)
            self.send_header("Location", where)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *args):
            pass

    api = http.server.HTTPServer(("127.0.0.1", 0), Redirect)
    threading.Thread(target=api.serve_forever, daemon=True).start()
    try:
        with pytest.raises(OddsFloorError) as caught:
            Client(api_key=FAKE_KEY, base_url=f"http://127.0.0.1:{api.server_address[1]}", timeout=5).me()
    finally:
        for server in (api, other):
            server.shutdown()
            server.server_close()
    assert caught.value.status == 307
    assert where in caught.value.message
    assert reached == []


# ---- the fixes after review: each test here failed on the code before them ----------------


def test_a_redirect_is_refused_and_says_where_it_pointed(client, opener):
    opener.answer(b"", status=302, gzipped=False, extra_headers={"Location": "https://elsewhere.example/v1/feed/me"})
    with pytest.raises(OddsFloorError) as caught:
        client.me()
    assert caught.value.status == 302
    assert "https://elsewhere.example/v1/feed/me" in caught.value.message
    assert len(opener.requests) == 1


def test_a_redirect_without_a_location_is_refused_too(client, opener):
    opener.answer(b"", status=301, gzipped=False)
    with pytest.raises(OddsFloorError) as caught:
        client.me()
    assert caught.value.status == 301 and "redirect" in caught.value.message


def test_retry_on_429_off_raises_at_once(opener, monkeypatch):
    slept = []
    monkeypatch.setattr(client_module.time, "sleep", slept.append)
    c = Client(api_key=FAKE_KEY, retry_on_429=False)
    c._opener = opener
    opener.answer({"error": "over your per-minute limit"}, status=429, extra_headers={"Retry-After": "7"})
    with pytest.raises(OddsFloorError) as caught:
        c.leagues()
    assert caught.value.status == 429 and caught.value.retry_after == 7.0
    assert slept == [] and len(opener.requests) == 1


# Every REST method takes `extra`, sent after its own params, exactly as given.
EXTRA = [
    (lambda c, x: c.me(extra=x), "/v1/feed/me?"),
    (lambda c, x: c.books(extra=x), "/v1/feed/books?"),
    (lambda c, x: c.leagues(extra=x), "/v1/feed/leagues?"),
    (lambda c, x: c.events("nba", extra=x), "/v1/feed/events?league=nba&"),
    (lambda c, x: c.odds("nba", markets="moneyline", extra=x), "/v1/feed/odds?league=nba&markets=moneyline&"),
    (lambda c, x: c.event_odds("ev_1", extra=x), "/v1/feed/odds/ev_1?"),
    (lambda c, x: c.history("ev_1", extra=x), "/v1/feed/history/ev_1?"),
    (lambda c, x: c.live(extra=x), "/v1/feed/live?"),
    (lambda c, x: c.scores(extra=x), "/v1/feed/scores?"),
    (lambda c, x: c.injuries(extra=x), "/v1/feed/injuries?"),
    (lambda c, x: c.depth("nba", extra=x), "/v1/feed/depth?league=nba&"),
    (lambda c, x: c.depth(event_id="ev_1", extra=x), "/v1/feed/depth/ev_1?"),
    (lambda c, x: c.uptime(extra=x), "/v1/feed/uptime?"),
]


@pytest.mark.parametrize("call, prefix", EXTRA, ids=[p for _, p in EXTRA])
def test_extra_params_go_out_as_given(client, opener, call, prefix):
    opener.answer({})
    call(client, {"addedLater": "a b", "count": 5, "notSent": None})
    assert opener.urls == [BASE + prefix + "addedLater=a%20b&count=5"]


def test_extra_cant_give_a_param_twice_or_a_value_it_cant_send(client, opener):
    with pytest.raises(ValueError):
        client.odds("nba", markets="moneyline", extra={"markets": "spread"})
    with pytest.raises(ValueError):
        client.odds("nba", extra={"league": "nhl"})
    with pytest.raises(TypeError):
        client.odds("nba", extra={"flag": True})
    with pytest.raises(TypeError):
        client.odds("nba", extra={"list": ["a", "b"]})
    assert opener.requests == []
    # A param the method takes but wasn't given can still come through extra.
    opener.answer({})
    client.odds("nba", extra={"markets": "moneyline"})
    assert opener.urls == [BASE + "/v1/feed/odds?league=nba&markets=moneyline"]


def test_a_param_the_method_doesnt_take_is_still_refused(client, opener):
    with pytest.raises(TypeError):
        client.odds("nba", market="moneyline")  # type: ignore[call-arg]
    assert opener.requests == []


@pytest.mark.parametrize("value, sent", [(True, "&stamps=1"), (1, "&stamps=1"), (False, ""), (0, ""), (None, "")])
def test_a_flag_sends_1_or_nothing(client, opener, value, sent):
    opener.answer({})
    client.odds("nba", stamps=value)
    assert opener.urls == [BASE + "/v1/feed/odds?league=nba" + sent]


@pytest.mark.parametrize("value", ["0", "1", "false", 2])
def test_a_flag_that_isnt_true_or_false_is_refused(client, opener, value):
    # The review: stamps="0" went out as stamps=1.
    with pytest.raises(TypeError):
        client.odds("nba", stamps=value)
    assert opener.requests == []


def test_one_name_params_refuse_a_list(client, opener):
    # The docs give `team` (and `state`, `status`) one value, never a comma list.
    with pytest.raises(TypeError):
        client.injuries(team=["Atlanta Hawks", "Boston Celtics"])  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        client.odds("nba", links=True, state=["pa"])  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        client.events(status=["upcoming"])  # type: ignore[arg-type]
    assert opener.requests == []


def test_spaces_around_names_are_trimmed(client, opener):
    for _ in range(3):
        opener.answer({})
    client.odds(" nba ", markets="moneyline, spread", books=[" draftkings", "fanduel "])
    client.events("nba, ,nhl")
    client.injuries(team=" Atlanta Hawks ")
    assert opener.urls == [
        BASE + "/v1/feed/odds?league=nba&markets=moneyline,spread&books=draftkings,fanduel",
        BASE + "/v1/feed/events?league=nba,nhl",
        BASE + "/v1/feed/injuries?team=Atlanta%20Hawks",
    ]
    with pytest.raises(ValueError):
        client.odds("nba", books=[" ", ""])


def test_a_base_url_without_a_scheme_is_an_oddsfloor_error():
    with pytest.raises(OddsFloorError) as caught:
        Client(api_key=FAKE_KEY, base_url="api.oddsfloor.com").me()
    assert caught.value.status is None
    assert isinstance(caught.value.__cause__, ValueError)


def test_a_200_that_isnt_json_is_an_error_with_status_200(client, opener):
    opener.answer(b"<html>maintenance</html>", gzipped=False)
    with pytest.raises(OddsFloorError) as caught:
        client.me()
    assert caught.value.status == 200 and "wasn't JSON" in caught.value.message
    assert caught.value.body == "<html>maintenance</html>"
    assert isinstance(caught.value.__cause__, ValueError)


def test_a_200_that_wont_decode_carries_its_status(client, opener):
    opener._answers.append((200, b"not gzip at all", headers({"Content-Encoding": "gzip"})))
    with pytest.raises(OddsFloorError) as caught:
        client.me()
    assert caught.value.status == 200
    assert isinstance(caught.value.__cause__, (OSError, EOFError))
