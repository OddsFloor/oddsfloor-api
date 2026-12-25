"""The stream against a fake socket: what it sends, what it yields, how it handles closes."""

from __future__ import annotations

import json
import os
import socket
import subprocess
import threading
import sys
import time
import types
from typing import Any, Callable, List, Optional

import pytest

pytest.importorskip("websockets")

from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosedError, ConnectionClosedOK, InvalidStatus
from websockets.frames import Close
from websockets.http11 import Response

import oddsfloor.stream as stream_module
from oddsfloor import Board, Client, OddsFloorError, Stream

from . import docs_frames as docs
from .conftest import FAKE_KEY

URL = "wss://api.oddsfloor.com/v1/feed/ws"

# The docs' own subscribe ops.
NBA_ODDS = {"league": "nba", "markets": ["moneyline", "spread", "total"], "books": ["draftkings", "fanduel"]}
NBA_LIVE = {"channel": "live", "league": "nba"}


@pytest.fixture(autouse=True)
def waits_at_their_cap(monkeypatch):
    # Each reconnect waits a random part of its cap. Here the draw is always the whole cap,
    # so a test can name each wait. test_each_wait_is_a_random_part_of_its_cap checks the draw.
    monkeypatch.setattr(stream_module, "random", types.SimpleNamespace(random=lambda: 1.0), raising=False)


def closed(code: int, reason: str = "") -> ConnectionClosedError:
    return ConnectionClosedError(Close(code, reason), None)


class Raw:
    """A frame handed over exactly as written, not as JSON."""

    def __init__(self, data: Any) -> None:
        self.data = data


class FakeSocket:
    """Plays a script: each item is a frame to hand over, an exception to raise, a Raw frame,
    or a function to call on the way (to move a fake clock, say)."""

    def __init__(self, *script: Any) -> None:
        self.script = list(script)
        self.sent: List[Any] = []
        self.closed = False
        self.entered = False
        self.fail_sends: Optional[BaseException] = None

    def __enter__(self) -> "FakeSocket":
        self.entered = True
        return self

    def __exit__(self, *exc: Any) -> None:
        self.closed = True

    def send(self, text: str) -> None:
        # websockets 17.1 warns about a connection that's sent on before it was entered.
        assert self.entered, "the connection must be used as a context manager before a send"
        if self.fail_sends is not None:
            raise self.fail_sends
        self.sent.append(json.loads(text))

    def recv(self) -> Any:
        while self.script and callable(self.script[0]) and not isinstance(self.script[0], BaseException):
            self.script.pop(0)()
        if not self.script:
            raise ConnectionClosedOK(Close(1000, ""), Close(1000, ""))
        item = self.script.pop(0)
        if isinstance(item, BaseException):
            raise item
        if isinstance(item, Raw):
            return item.data
        return json.dumps(item)

    def close(self) -> None:
        self.closed = True


class BlockingSocket(FakeSocket):
    """Like FakeSocket, but once its script is played it waits in recv() until it's closed,
    the way a real socket with nothing moving does."""

    def __init__(self, *script: Any) -> None:
        super().__init__(*script)
        self._gone = threading.Event()

    def recv(self) -> Any:
        if self.script:
            return super().recv()
        self._gone.wait(30)
        raise ConnectionClosedOK(Close(1000, ""), Close(1000, ""))

    def __exit__(self, *exc: Any) -> None:
        self.close()

    def close(self) -> None:
        self.closed = True
        self._gone.set()


class Connector:
    """What websockets says connect() will return in a later release: a context manager that
    connects on enter and hands over the connection then, with no send() or recv() of its own."""

    def __init__(self, sock: FakeSocket) -> None:
        self.sock = sock
        self.exited = False

    def __enter__(self) -> FakeSocket:
        return self.sock.__enter__()

    def __exit__(self, *exc: Any) -> None:
        self.exited = True
        self.sock.__exit__(*exc)


def advance(clock: "FakeTime", seconds: float) -> Callable[[], None]:
    def move() -> None:
        clock.now += seconds

    return move


class FakeConnect:
    def __init__(self, *outcomes: Any) -> None:
        self.outcomes = list(outcomes)
        self.calls: List[Any] = []

    def __call__(self, url: str, **kwargs: Any) -> Any:
        self.calls.append((url, kwargs))
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome


class FakeTime:
    def __init__(self) -> None:
        self.now = 0.0
        self.slept: List[float] = []

    def clock(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.slept.append(round(seconds, 3))
        self.now += seconds


def stream(subs: Any, connect: FakeConnect, clock: FakeTime, **kwargs: Any) -> Stream:
    return Stream(FAKE_KEY, URL, subs, _connect=connect, _sleep=clock.sleep, _clock=clock.clock, **kwargs)


def take(s: Stream, n: int) -> List[Any]:
    out = []
    for frame in s:
        out.append(frame)
        if len(out) == n:
            break
    return out


HELLO = {"type": "hello", "serverNow": 1796101800000, "key": {"id": "k_3f9a1c2e", "name": "Your app", "last4": "Xy7Q"}}


def test_signs_in_with_the_header_and_sends_the_docs_subscribe_ops():
    sock = FakeSocket(HELLO)
    connect = FakeConnect(sock)
    take(stream([NBA_ODDS, NBA_LIVE], connect, FakeTime()), 1)
    (url, kwargs), = connect.calls
    assert url == URL
    assert kwargs["additional_headers"] == {"x-api-key": FAKE_KEY}
    assert kwargs["max_size"] is None  # a league's snapshot is one frame of many MB
    # Exactly as the docs write them, `op` first.
    assert sock.sent == [
        {"op": "subscribe", "league": "nba", "markets": ["moneyline", "spread", "total"], "books": ["draftkings", "fanduel"]},
        {"op": "subscribe", "channel": "live", "league": "nba"},
    ]
    assert all(list(op)[0] == "op" for op in sock.sent)
    assert sock.closed  # leaving the loop closes the socket


def test_every_frame_comes_through_untouched():
    frames = [
        HELLO,
        {"type": "subscribed", "sub": "odds|nba|*|*"},
        docs.odds_snapshot_frame(),
        docs.odds_changes_frame(),
        {"type": "pong", "serverNow": 1796101802000},
        {"type": "error", "error": "live prices aren't on this key"},
    ]
    got = take(stream({"league": "nba"}, FakeConnect(FakeSocket(*frames)), FakeTime()), len(frames))
    assert got == frames


@pytest.mark.parametrize("code", [1001, 1012, 1006, 1011])
def test_a_restart_or_a_drop_reconnects_and_subscribes_again(code):
    first = FakeSocket(HELLO, closed(code, "restart") if code != 1006 else ConnectionClosedError(None, None))
    second = FakeSocket(HELLO, {"type": "subscribed", "sub": "odds|nba|*|*"})
    clock = FakeTime()
    s = stream([NBA_ODDS], FakeConnect(first, second), clock)
    got = take(s, 3)
    assert [f["type"] for f in got] == ["hello", "hello", "subscribed"]
    assert first.sent == second.sent == [{"op": "subscribe", **NBA_ODDS}]
    assert s.reconnects == 1 and clock.slept == [0.5]


@pytest.mark.parametrize("code", [4401, 4408, 4429, 4499, 1008])
def test_closes_that_a_reconnect_wont_fix_are_raised(code):
    connect = FakeConnect(FakeSocket(HELLO, closed(code, "server reason")))
    with pytest.raises(OddsFloorError) as caught:
        take(stream([NBA_ODDS], connect, FakeTime()), 5)
    assert caught.value.close_code == code
    assert "server reason" in caught.value.message
    assert len(connect.calls) == 1


def test_reconnect_false_raises_on_any_close():
    with pytest.raises(OddsFloorError) as caught:
        take(stream([NBA_ODDS], FakeConnect(FakeSocket(HELLO, closed(1001))), FakeTime(), reconnect=False), 5)
    assert caught.value.close_code == 1001


def test_a_401_on_the_connect_is_raised():
    refused = InvalidStatus(Response(401, "Unauthorized", Headers(), b'{"error":"wrong key"}'))
    with pytest.raises(OddsFloorError) as caught:
        take(stream([NBA_ODDS], FakeConnect(refused), FakeTime()), 1)
    assert caught.value.status == 401 and caught.value.message == "wrong key"


def test_a_503_on_the_connect_is_tried_again():
    full = InvalidStatus(Response(503, "Service Unavailable", Headers(), b""))
    clock = FakeTime()
    got = take(stream([NBA_ODDS], FakeConnect(full, full, FakeSocket(HELLO)), clock), 1)
    assert got == [HELLO] and clock.slept == [0.5, 1.0]


def test_a_first_connect_that_fails_is_raised_not_retried():
    connect = FakeConnect(OSError("no route to host"))
    with pytest.raises(OddsFloorError) as caught:
        take(stream([NBA_ODDS], connect, FakeTime()), 1)
    assert "no route to host" in caught.value.message and len(connect.calls) == 1


def test_waits_grow_and_a_hello_doesnt_start_them_over():
    # The review's flap probe: a server that says hello, sends a snapshot and closes got 20
    # connects in 10 seconds, since every hello set the wait back to 0.5 s.
    clock = FakeTime()
    connect = FakeConnect(
        FakeSocket(HELLO, ConnectionClosedError(None, None)),
        OSError("down"),
        OSError("down"),
        FakeSocket(HELLO, ConnectionClosedError(None, None)),
        FakeSocket(HELLO),
    )
    take(stream([NBA_ODDS], connect, clock), 3)
    assert clock.slept == [0.5, 1.0, 2.0, 4.0]


def test_the_waits_start_over_only_after_a_minute_up():
    clock = FakeTime()
    connect = FakeConnect(
        FakeSocket(HELLO, closed(1001)),
        FakeSocket(HELLO, closed(1001)),
        FakeSocket(HELLO, advance(clock, 61), closed(1001)),  # up a minute: the next wait starts over
        FakeSocket(HELLO, advance(clock, 59), closed(1001)),  # up under a minute: it doesn't
        FakeSocket(HELLO),
    )
    take(stream([NBA_ODDS], connect, clock), 5)
    assert clock.slept == [0.5, 1.0, 0.5, 1.0]


def test_the_waits_stop_growing_at_30_seconds():
    clock = FakeTime()
    connect = FakeConnect(FakeSocket(HELLO, ConnectionClosedError(None, None)), *[OSError("down")] * 7, FakeSocket(HELLO))
    take(stream([NBA_ODDS], connect, clock), 2)
    assert clock.slept == [0.5, 1.0, 2.0, 4.0, 8.0, 16.0, 30.0, 30.0]


def test_each_wait_is_a_random_part_of_its_cap():
    # Full jitter: a wait is anywhere from 0 up to its cap, so clients dropped together don't
    # all come back in the same instant.
    draws = iter([0.0, 0.5, 0.25])
    clock = FakeTime()
    connect = FakeConnect(*[FakeSocket(HELLO, closed(1001)) for _ in range(3)], FakeSocket(HELLO))
    take(stream([NBA_ODDS], connect, clock, _random=lambda: next(draws)), 4)
    assert clock.slept == [0.0, 0.5, 0.5]  # 0 of 0.5, half of 1, a quarter of 2


@pytest.mark.parametrize(
    "error",
    [closed(1009, "frame too big"), ConnectionClosedError(None, Close(1009, "frame too big"))],
    ids=["the server closed with 1009", "this end closed with 1009"],
)
def test_a_frame_too_big_is_raised_not_looped(error):
    connect = FakeConnect(FakeSocket(HELLO, error))
    with pytest.raises(OddsFloorError) as caught:
        take(stream([NBA_ODDS], connect, FakeTime()), 5)
    assert caught.value.close_code == 1009 and caught.value.status is None
    assert "too big" in caught.value.message
    assert len(connect.calls) == 1


@pytest.mark.parametrize("raw", [Raw("not json"), Raw(b"\xff\xfe not utf-8")], ids=["text", "bytes"])
def test_a_frame_that_isnt_json_is_raised(raw):
    with pytest.raises(OddsFloorError) as caught:
        take(stream([NBA_ODDS], FakeConnect(FakeSocket(HELLO, raw)), FakeTime()), 5)
    assert "wasn't JSON" in caught.value.message and caught.value.status is None


def test_a_send_on_a_socket_that_just_dropped_doesnt_raise():
    # The read loop sees the drop and reconnects; a subscription added meanwhile goes then.
    sock = FakeSocket(HELLO, HELLO)
    s = stream([NBA_ODDS], FakeConnect(sock), FakeTime())
    for frame in s:
        sock.fail_sends = ConnectionClosedError(None, None)
        s.ping()
        s.subscribe(NBA_LIVE)
        break
    assert {"op": "subscribe", **NBA_LIVE} in s.subscriptions


def test_it_works_when_connect_returns_a_context_manager():
    # websockets 17.1 deprecates connect() handing over a connection directly. The supported
    # form is `with connect(...) as websocket`, which also works on 15 and 16.
    sock = FakeSocket(HELLO)
    connector = Connector(sock)
    s = stream([NBA_ODDS], FakeConnect(connector), FakeTime())
    assert take(s, 1) == [HELLO]
    assert sock.sent == [{"op": "subscribe", **NBA_ODDS}]
    assert connector.exited


def test_the_connect_asks_for_no_size_cap_and_a_short_close():
    connect = FakeConnect(FakeSocket(HELLO))
    take(stream([NBA_ODDS], connect, FakeTime()), 1)
    (_, kwargs), = connect.calls
    assert kwargs["max_size"] is None
    assert kwargs["close_timeout"] <= 2  # close() never waits long on a server that's gone quiet
    assert kwargs["create_connection"].__name__ == "_NoRedirects"


def test_close_wakes_a_reconnect_wait(monkeypatch):
    monkeypatch.setattr(stream_module, "_FIRST_WAIT", 30.0)  # the first wait after a drop: 30 s
    s = Stream(FAKE_KEY, URL, [NBA_ODDS], _connect=FakeConnect(FakeSocket(HELLO, closed(1001)), BlockingSocket(HELLO)))
    got: List[Any] = []
    done = threading.Event()

    def run() -> None:
        for frame in s:
            got.append(frame)
        done.set()

    threading.Thread(target=run, daemon=True).start()
    time.sleep(0.3)  # in the 30-second wait by now
    started = time.monotonic()
    s.close()
    closing = time.monotonic() - started
    assert done.wait(2), "the loop should end within a moment of close()"
    assert closing < 1 and got == [HELLO]


def test_close_wakes_a_send_waiting_for_the_message_window():
    sock = BlockingSocket(HELLO)
    s = Stream(FAKE_KEY, URL, [NBA_ODDS], _connect=FakeConnect(sock))
    frames = iter(s)
    assert next(frames) == HELLO  # open, with its one subscribe sent

    def pings() -> None:
        for _ in range(30):
            s.ping()  # 1 subscribe + 30 pings: the 31st message waits about 10 s for the window

    sender = threading.Thread(target=pings, daemon=True)
    sender.start()
    time.sleep(0.3)
    started = time.monotonic()
    s.close()
    closing = time.monotonic() - started
    sender.join(2)
    assert closing < 1, f"close() took {closing:.1f} s"
    assert not sender.is_alive(), "the waiting send should give up at close()"
    assert len(sock.sent) == 30
    frames.close()


def test_more_than_20_subscriptions_are_refused():
    subs = [{"league": f"l{i}"} for i in range(21)]
    with pytest.raises(ValueError):
        stream(subs, FakeConnect(), FakeTime())
    s = stream(subs[:20], FakeConnect(), FakeTime())
    with pytest.raises(ValueError):
        s.subscribe(subs[20])


def test_never_more_than_30_messages_in_10_seconds():
    clock = FakeTime()
    sock = FakeSocket(HELLO, HELLO)
    s = stream([{"league": f"l{i}"} for i in range(20)], FakeConnect(sock), clock)
    for frame in s:
        for _ in range(10):
            s.ping()  # 20 subscribes and 10 pings: 30 at t=0, no wait
        assert clock.slept == []
        s.ping()  # the 31st waits for the first to leave the window
        break
    assert clock.slept == [10.5]
    assert len(sock.sent) == 31 and sock.sent[-1] == {"op": "ping"}


def test_unsubscribe_is_sent_and_not_resubscribed_after_a_reconnect():
    first = FakeSocket(HELLO, closed(1001))
    second = FakeSocket(HELLO)
    s = stream([NBA_ODDS, NBA_LIVE], FakeConnect(first, second), FakeTime())
    for frame in s:
        if frame["type"] == "hello" and s.reconnects == 0:
            s.unsubscribe(NBA_LIVE)
        else:
            break
    assert first.sent[-1] == {"op": "unsubscribe", "channel": "live", "league": "nba"}
    assert second.sent == [{"op": "subscribe", **NBA_ODDS}]


def test_a_board_kept_from_the_stream_and_replaced_after_a_reconnect():
    sub = "odds|nba|*|*"
    first = FakeSocket(HELLO, docs.odds_snapshot_frame(sub), docs.odds_changes_frame(sub), closed(1001))
    # After the reconnect the docs' first frame is the full answer again.
    second = FakeSocket(HELLO, docs.odds_snapshot_frame(sub))
    board = Board()
    s = stream({"league": "nba"}, FakeConnect(first, second), FakeTime())
    prices = []
    for frame in s:
        board.apply(frame)
        if frame["type"] in ("snapshot", "changes"):
            prices.append(board.price(event=docs.EVENT, market="moneyline", book="draftkings",
                                      outcome="Philadelphia 76ers")["american"])
        if len(prices) == 3:
            break
    assert prices == [-225, -230, -225]


def test_client_stream_builds_the_socket_url_without_connecting():
    s = Client(api_key=FAKE_KEY).stream({"league": "nba"})
    assert s.url == URL and s.subscriptions == [{"op": "subscribe", "league": "nba"}]
    local = Client(api_key=FAKE_KEY, base_url="http://127.0.0.1:8080").stream([])
    assert local.url == "ws://127.0.0.1:8080/v1/feed/ws"


def test_a_subscription_is_a_subscribe_op():
    with pytest.raises(ValueError):
        stream({"op": "unsubscribe", "league": "nba"}, FakeConnect(), FakeTime())
    with pytest.raises(TypeError):
        stream(["nba"], FakeConnect(), FakeTime())


def test_a_subscription_field_the_docs_dont_name_is_refused():
    # The review: {"market": [...]} went out as written, and the server would take it as
    # every market.
    with pytest.raises(ValueError) as caught:
        stream({"league": "nba", "market": ["moneyline"]}, FakeConnect(), FakeTime())
    assert "'market'" in str(caught.value)
    s = stream([], FakeConnect(), FakeTime())
    with pytest.raises(ValueError):
        s.subscribe({"league": "nba", "book": "fanduel"})


def test_subscriptions_are_written_the_docs_way():
    s = stream(
        [
            {"league": ["nba", " nhl "], "markets": " moneyline, spread "},
            {"leagues": [" nba", "ncaab "], "books": [" draftkings ", "fanduel"], "state": None},
            {"league": "nba", "stamps": True, "extra": {"addedLater": {"x": 1}}},
        ],
        FakeConnect(),
        FakeTime(),
    )
    assert s.subscriptions == [
        # "`league` can be one league, a comma list (`"nhl,ncaab"`) or `leagues` as an array"
        {"op": "subscribe", "league": "nba,nhl", "markets": "moneyline,spread"},
        {"op": "subscribe", "leagues": ["nba", "ncaab"], "books": ["draftkings", "fanduel"]},
        {"op": "subscribe", "league": "nba", "stamps": True, "addedLater": {"x": 1}},
    ]


def test_extra_in_a_subscription_cant_repeat_a_field_or_change_the_op():
    for bad in ({"league": "nba", "extra": {"league": "nhl"}}, {"league": "nba", "extra": {"op": "unsubscribe"}}):
        with pytest.raises(ValueError):
            stream(bad, FakeConnect(), FakeTime())


def test_one_cut_written_two_ways_is_one_subscription():
    s = stream([{"league": "nba"}, {"league": ["nba"]}, {"league": " nba "}], FakeConnect(), FakeTime())
    assert s.subscriptions == [{"op": "subscribe", "league": "nba"}]
    s.unsubscribe({"league": ["nba"]})
    assert s.subscriptions == []


def test_import_works_without_websockets_and_the_stream_says_what_to_install():
    # websockets is installed here, so hide it from a fresh interpreter.
    src = os.path.join(os.path.dirname(__file__), os.pardir, "src")
    code = (
        "import sys; sys.modules['websockets'] = None\n"
        f"sys.path.insert(0, {os.path.abspath(src)!r})\n"
        "import oddsfloor\n"
        "c = oddsfloor.Client(api_key='x')\n"
        "try:\n"
        "    c.stream({'league': 'nba'})\n"
        "except ImportError as e:\n"
        "    print('IMPORT_ERROR', e)\n"
    )
    out = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    assert 'IMPORT_ERROR the stream needs the websockets package: pip install "oddsfloor[stream]"' in out.stdout


# ---- once through the real websockets client, against a server on this machine -------------


def test_through_real_websockets(monkeypatch):
    from websockets.sync.server import serve

    import oddsfloor.stream as stream_module

    monkeypatch.setattr(stream_module, "_FIRST_WAIT", 0.01)  # keep the reconnect wait short
    seen = []

    def refuse_wrong_keys(connection, request):
        if request.headers.get("x-api-key") != FAKE_KEY:
            return connection.respond(401, '{"error":"wrong key"}')
        return None

    def handler(ws):
        seen.append(ws.request.path)
        ws.send(json.dumps(HELLO))
        op = json.loads(ws.recv())
        seen.append(op)
        ws.send(json.dumps({"type": "subscribed", "sub": "odds|nba|*|*"}))
        if len([s for s in seen if isinstance(s, dict)]) == 1:
            ws.close(1001, "restart")  # the first socket: the service restarts
            return
        ws.send(json.dumps(docs.odds_snapshot_frame()))
        try:
            ws.recv()
        except Exception:
            pass

    with serve(handler, "127.0.0.1", 0, process_request=refuse_wrong_keys) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{server.socket.getsockname()[1]}"

        s = Client(api_key=FAKE_KEY, base_url=base, timeout=5).stream({"league": "nba"})
        board = Board()
        types = []
        for frame in s:
            types.append(frame["type"])
            board.apply(frame)
            if frame["type"] == "snapshot":
                break
        assert types == ["hello", "subscribed", "hello", "subscribed", "snapshot"]
        assert seen == ["/v1/feed/ws", {"op": "subscribe", "league": "nba"}] * 2
        assert s.reconnects == 1 and board.loaded

        with pytest.raises(OddsFloorError) as caught:
            for _ in Client(api_key="ofk_wrong", base_url=base, timeout=5).stream({"league": "nba"}):
                pass
        assert caught.value.status == 401 and caught.value.message == "wrong key"
        server.shutdown()


def test_a_redirect_on_the_connect_is_refused_and_the_other_host_gets_nothing():
    # The review's probe: websockets 17 follows a redirect on the connect and sends the
    # x-api-key header to the host it names. 15 and 16 don't follow; all three must refuse.
    from websockets.sync.server import serve

    reached = []

    def other_handler(ws):
        reached.append(ws.request.headers.get("x-api-key"))

    with serve(other_handler, "127.0.0.1", 0) as other:
        threading.Thread(target=other.serve_forever, daemon=True).start()
        where = f"ws://127.0.0.1:{other.socket.getsockname()[1]}/v1/feed/ws"
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen()

        def redirect_every_connect() -> None:
            while True:
                try:
                    conn, _ = listener.accept()
                except OSError:
                    return
                with conn:
                    conn.recv(65536)
                    conn.sendall(
                        f"HTTP/1.1 302 Found\r\nLocation: {where}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode()
                    )

        threading.Thread(target=redirect_every_connect, daemon=True).start()
        base = f"http://127.0.0.1:{listener.getsockname()[1]}"
        try:
            # reconnect=False: if a redirect were followed, the other host's close ends the
            # test instead of starting another round.
            with pytest.raises(OddsFloorError) as caught:
                for _ in Client(api_key=FAKE_KEY, base_url=base, timeout=5).stream({"league": "nba"}, reconnect=False):
                    pass
        finally:
            listener.close()
            other.shutdown()
    assert reached == []
    assert caught.value.status == 302
    assert where in caught.value.message


def test_close_during_the_connect_ends_the_stream_without_a_frame():
    # The review's close-race probe: close() while the connect is in flight, and the loop
    # used to carry on with the socket the connect came back with.
    from websockets.sync.server import serve

    def slow_handshake(connection, request):
        time.sleep(1.0)
        return None

    def handler(ws):
        for i in range(40):
            try:
                ws.send(json.dumps({"type": "pong", "serverNow": i}))
            except Exception:
                return
            time.sleep(0.05)

    with serve(handler, "127.0.0.1", 0, process_request=slow_handshake) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{server.socket.getsockname()[1]}"
        s = Client(api_key=FAKE_KEY, base_url=base, timeout=5).stream({"league": "nba"})
        frames: List[Any] = []
        done = threading.Event()

        def run() -> None:
            for frame in s:
                frames.append(frame)
            done.set()

        threading.Thread(target=run, daemon=True).start()
        time.sleep(0.3)
        s.close()
        ended = done.wait(4)
        server.shutdown()
    assert ended, "the loop should end once the connect it was in comes back"
    assert frames == []
