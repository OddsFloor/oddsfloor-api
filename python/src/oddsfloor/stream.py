"""The WebSocket stream, ``wss://api.oddsfloor.com/v1/feed/ws``: every frame as a dict.

Needs the optional extra: ``pip install "oddsfloor[stream]"`` (the ``websockets``
package, 15 or newer, tested through 17). Importing this module doesn't need it; opening
a stream does.

Keep your key server-side: the key goes in the ``x-api-key`` header of the connect, the
way the docs sign in a client that can set headers.
"""

from __future__ import annotations

import collections
import contextlib
import json
import random
import threading
import time
from typing import Any, Callable, Deque, Dict, Iterable, Iterator, List, Mapping, Optional, Tuple, Type, Union

from ._version import __version__
from .errors import OddsFloorError, _redirect_refused

# The docs: "Subscribe (up to 20 per socket, 3 sockets per key, 30 messages per socket per
# 10 seconds)". The socket count is per key, across processes, so it's yours to keep.
MAX_SUBSCRIPTIONS = 20
MAX_MESSAGES = 30
# The docs' window is 10 seconds. Half a second more leaves room for a message that took
# its time to reach the server, so we never send the 31st inside the server's window.
_WINDOW_SECONDS = 10.5

# The fields a subscribe op takes, from the docs: `channel`, `league` (one, or a comma
# list) or `leagues` (an array), `markets`, `books`, and `stamps`, `links` and `state`.
# Anything else is most likely a typo (`market` for `markets`), and a filter the server
# doesn't know would get you the whole league. So it's refused; a field the docs add
# after this release goes in the subscription's `extra`, which is sent as given.
SUBSCRIBE_FIELDS = ("channel", "league", "leagues", "markets", "books", "stamps", "links", "state")

# Close codes we stop on, with what each one means. Reconnecting with the same
# subscriptions wouldn't fix any of them, so they're raised, not retried.
_STOP_CODES = {
    1008: "the server refused this socket by policy",
    1009: "a frame was too big for one end of the socket",
    4401: (
        "the key was refused: a wrong key, no sign-in within 5 seconds, or a key that's "
        "replaced, revoked, turned off or past its end date"
    ),
    4408: (
        "this socket fell too far behind. Subscribe again to fewer leagues, or with "
        "markets and books set"
    ),
    4429: "a fourth socket on one key, or more than 30 messages in 10 seconds",
}

# Waits between reconnects: a random part of a cap that starts at 0.5 s and doubles up to
# 30 s ("full jitter", so clients dropped together don't all come back at once). The cap
# starts over only once a connection has stayed up a minute: a server that says hello and
# drops the line at once is waited out longer each time.
_FIRST_WAIT = 0.5
_LONGEST_WAIT = 30.0
_STEADY_SECONDS = 60.0

# How long close() waits for the server to answer its close frame before it drops the
# line. websockets' own default is 10 seconds.
_CLOSE_TIMEOUT = 1.0

Subscription = Mapping[str, Any]

_websockets: Optional[Tuple[Any, ...]] = None


def _load_websockets() -> Tuple[Callable[..., Any], Type[Any], Type[BaseException], Type[BaseException], Type[BaseException]]:
    global _websockets
    if _websockets is None:
        try:
            from websockets.exceptions import ConnectionClosed, InvalidStatus, WebSocketException
            from websockets.sync.client import ClientConnection, connect
        except ImportError as e:
            raise ImportError(
                'the stream needs the websockets package: pip install "oddsfloor[stream]"'
            ) from e

        class _NoRedirects(ClientConnection):
            """A connection that refuses a redirect on the connect.

            websockets 17 follows a 3xx on the connect and sends our headers, the key
            included, to the host it names (it strips only `Authorization` and cookies).
            It follows only an answer that comes out of the handshake as `InvalidStatus`,
            so a 3xx is turned into our own error here, before websockets sees it, and no
            second request is made. 15 and 16 don't follow redirects; this gives the same
            error there.
            """

            def handshake(self, *args: Any, **kwargs: Any) -> None:
                try:
                    super().handshake(*args, **kwargs)
                except InvalidStatus as e:
                    status = int(e.response.status_code)
                    if 300 <= status < 400:
                        raise _redirect_refused(status, e.response.headers.get("Location"), _body_text(e.response)) from None
                    raise

        _websockets = (connect, _NoRedirects, ConnectionClosed, InvalidStatus, WebSocketException)
    return _websockets


def _subscribe_op(sub: Subscription) -> Dict[str, Any]:
    """A subscribe op as the docs write one, `op` first, checked field by field."""
    if not isinstance(sub, Mapping):
        raise TypeError("a subscription is a dict, written the way the docs write a subscribe op")
    op = sub.get("op", "subscribe")
    if op != "subscribe":
        raise ValueError(f"a subscription's op is 'subscribe', not {op!r}")
    out: Dict[str, Any] = {"op": "subscribe"}
    for name, value in sub.items():
        if name in ("op", "extra"):
            continue
        if name not in SUBSCRIBE_FIELDS:
            raise ValueError(
                f"a subscribe doesn't take {name!r}. It takes: {', '.join(SUBSCRIBE_FIELDS)}. "
                "A field the docs add later goes in extra={...}"
            )
        if value is None:
            continue  # left out, like an argument you don't give
        if name == "league":
            # "`league` can be one league, a comma list (`"nhl,ncaab"`) or `leagues` as an
            # array": a list given as `league` is sent as the comma list.
            value = ",".join(_items(name, value))
        elif name in ("leagues", "markets", "books"):
            # Arrays stay arrays, comma lists stay comma lists, with spaces trimmed.
            items = _items(name, value)
            value = ",".join(items) if isinstance(value, str) else items
        out[name] = value
    extra = sub.get("extra")
    if extra is not None:
        if not isinstance(extra, Mapping):
            raise TypeError("a subscription's extra is a dict of fields, sent as given")
        for name, value in extra.items():
            if name == "op" or name in out:
                raise ValueError(f"{name!r} is given twice in one subscription, or it's the op")
            out[name] = value
    return out


def _items(name: str, value: Any) -> List[str]:
    items = value.split(",") if isinstance(value, str) else [str(v) for v in value]
    items = [item.strip() for item in items if item.strip()]
    if not items:
        raise ValueError(f"{name} is empty: leave it out to get every one")
    return items


class Stream:
    """An open socket's frames, one dict per frame, as the API sent it.

    Iterate it once. Every frame comes through: ``hello``, ``subscribed``, ``snapshot``,
    ``changes``, ``pong``, ``unsubscribed`` and ``error`` (an ``error`` can be about one
    subscription while the others carry on, so it's yielded, not raised). Feed them to a
    :class:`oddsfloor.Board` to keep a copy.

    What it does for you, from the docs:

    - Signs in with the ``x-api-key`` header on the connect.
    - Sends each subscription as ``{"op": "subscribe", ...}``, and again after a reconnect.
      A field the docs don't name raises before anything is sent; put a field the docs
      add later in the subscription's ``extra``.
    - Keeps to 20 subscriptions per socket and 30 messages per 10 seconds.
    - Answers the server's pings (websockets does that on its own).
    - Reconnects and subscribes again after close code ``1001`` (the socket service
      restarted), ``1012`` (your plan changed) and a dropped line (``1006``), and after an
      HTTP ``503`` on the connect ("try again"). Each wait is a random part of a cap that
      doubles from 0.5 to 30 seconds, and starts over once a connection stays up a minute.
    - Raises :class:`oddsfloor.OddsFloorError` on an HTTP answer to the connect (a ``401``
      for a wrong key, a redirect, which is never followed), on a frame that isn't JSON,
      and on close codes ``1008``, ``1009`` (a frame too big), ``4401``, ``4408``,
      ``4429`` and any other ``4xxx`` (``close_code`` says which).

    A reconnect sends a fresh ``snapshot`` for every subscription, which a Board takes as
    a full replacement. ``reconnects`` counts them.

    ``close()`` works from any thread and returns within about a second, even mid wait.
    The iteration ends then; mid connect, it ends as soon as the connect comes back, with
    no frame from that socket.
    """

    def __init__(
        self,
        api_key: str,
        url: str,
        subscriptions: Union[Subscription, Iterable[Subscription]],
        *,
        open_timeout: float = 30,
        reconnect: bool = True,
        _connect: Optional[Callable[..., Any]] = None,
        _sleep: Optional[Callable[[float], None]] = None,
        _clock: Callable[[], float] = time.monotonic,
        _random: Optional[Callable[[], float]] = None,
    ) -> None:
        (connect, self._connection_class, self._ConnectionClosed, self._InvalidStatus,
         self._WebSocketException) = _load_websockets()
        self._connect = _connect or connect
        subs = [subscriptions] if isinstance(subscriptions, Mapping) else list(subscriptions)
        self._subs: List[Dict[str, Any]] = []
        for sub in subs:
            op = _subscribe_op(sub)
            if op not in self._subs:
                self._subs.append(op)
        if len(self._subs) > MAX_SUBSCRIPTIONS:
            raise ValueError(f"{len(self._subs)} subscriptions: the docs allow up to {MAX_SUBSCRIPTIONS} per socket")
        self._api_key = api_key
        self.url = url
        self._open_timeout = open_timeout
        self._reconnect = reconnect
        self._sleep = _sleep
        self._clock = _clock
        self._random = _random if _random is not None else random.random
        self._ws: Any = None
        self._closed = False
        # Set by close(): wakes a reconnect wait or a send waiting for the message window.
        self._wake = threading.Event()
        self._iterating = False
        # `_lock` guards which socket is open; `_send_lock` puts sends in a line, one at a
        # time, so the message limit holds across threads. close() needs only `_lock`.
        self._lock = threading.Lock()
        self._send_lock = threading.Lock()
        self._sent: Deque[float] = collections.deque()
        #: How many times the stream has reconnected.
        self.reconnects = 0

    # ---- what you call ----------------------------------------------------------------

    def __iter__(self) -> Iterator[Dict[str, Any]]:
        if self._iterating:
            raise RuntimeError("a Stream is iterated once: open another with client.stream()")
        self._iterating = True
        return self._frames()

    def __enter__(self) -> "Stream":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    @property
    def subscriptions(self) -> List[Dict[str, Any]]:
        """The subscribe ops this stream sends (and sends again after a reconnect)."""
        return [dict(op) for op in self._subs]

    def subscribe(self, sub: Subscription) -> None:
        """Add a subscription. Sent now if the socket is open, and on every reconnect."""
        op = _subscribe_op(sub)
        if op not in self._subs:
            if len(self._subs) >= MAX_SUBSCRIPTIONS:
                raise ValueError(f"the docs allow up to {MAX_SUBSCRIPTIONS} subscriptions per socket")
            self._subs.append(op)
        self._send(op)

    def unsubscribe(self, sub: Subscription) -> None:
        """Drop a subscription. The docs: "An unsubscribe names the same cut as its subscribe"."""
        op = _subscribe_op(sub)
        if op in self._subs:
            self._subs.remove(op)
        self._send({**op, "op": "unsubscribe"})

    def ping(self) -> None:
        """Send the docs' ``{"op": "ping"}``. The answer is a ``pong`` frame."""
        self._send({"op": "ping"})

    def close(self) -> None:
        """Close the socket and end the iteration. Safe from another thread."""
        self._closed = True
        self._wake.set()
        self._drop_socket()

    # ---- inside -----------------------------------------------------------------------

    def _frames(self) -> Iterator[Dict[str, Any]]:
        failures = 0  # connects and connections that failed in a row: the next wait's cap
        opened_once = False
        try:
            while not self._closed:
                try:
                    ws, stack = self._open()
                except self._InvalidStatus as e:
                    error = _refused(e)
                    # The docs: "A connect when we're full gets HTTP `503`: try again."
                    # Anything else (a `401` for a wrong key) won't get better by asking again.
                    if error.status != 503 or not self._reconnect:
                        raise error from None
                    self._pause(self._backoff(failures))
                    failures += 1
                    continue
                except (OSError, self._WebSocketException) as e:
                    # Never connected: most likely a wrong URL or no network, so say so
                    # now. Once a stream has run, a failed reconnect is waited out.
                    if not opened_once or not self._reconnect:
                        raise OddsFloorError(f"couldn't open {self.url}: {e}") from e
                    self._pause(self._backoff(failures))
                    failures += 1
                    continue
                with self._lock:
                    late = self._closed
                    if not late:
                        self._ws = ws
                        self._sent = collections.deque()  # the message limit is per socket
                if late:
                    # close() came while the connect was in flight: close what it opened.
                    _quiet_close(ws)
                    stack.close()
                    return
                opened_once = True
                opened_at = self._clock()
                try:
                    with stack:
                        try:
                            for op in list(self._subs):
                                self._send(op)
                            while True:
                                yield _parse(ws.recv())
                        finally:
                            # Close with 1000 ourselves. Leaving the `with` on a `break`
                            # would close with 1011, "internal error".
                            self._drop_socket()
                except self._ConnectionClosed as e:
                    if self._closed:
                        return
                    code, reason = _close_of(e)
                    if code in _STOP_CODES or 4000 <= code <= 4999:
                        meaning = _STOP_CODES.get(code, "the server closed the socket")
                        raise OddsFloorError(_with_reason(meaning, reason), close_code=code) from None
                    if not self._reconnect:
                        raise OddsFloorError(_with_reason("the socket closed", reason), close_code=code) from None
                    # 1001: "If the socket service itself restarts, you get close code
                    # `1001`: reconnect and subscribe again." 1012: "this key's plan changed,
                    # reconnect". 1006: what a dropped line (or a client too far behind)
                    # sees, and the docs say "Reconnect and subscribe again". Any other
                    # close outside 4xxx is treated the same way.
                    if self._clock() - opened_at >= _STEADY_SECONDS:
                        failures = 0
                    self.reconnects += 1
                    self._pause(self._backoff(failures))
                    failures += 1
                finally:
                    self._drop_socket()
        finally:
            self._drop_socket()

    def _open(self) -> Tuple[Any, contextlib.ExitStack]:
        """Connect, and hand back the connection with the stack that closes it.

        websockets wants `with connect(...) as websocket` (17.1 deprecates using what
        connect() returns as the connection, and says a later release will return
        something else). This is that form, spelled so the `with` can outlive this call.
        """
        stack = contextlib.ExitStack()
        connecting = self._connect(
            self.url,
            additional_headers={"x-api-key": self._api_key},
            user_agent_header=f"oddsfloor-python/{__version__}",
            open_timeout=self._open_timeout,
            # A big league's first snapshot is one frame of tens of MB. websockets refuses
            # any frame over 1 MiB unless told otherwise.
            max_size=None,
            # The docs: "We send a WebSocket ping every 30 seconds. Most clients answer it
            # on their own." websockets does. Our own pings check the line from this end;
            # the wait for their answer is longer than websockets' default 20 seconds
            # because a big snapshot queued ahead of it can hold it back on a slow line.
            ping_interval=30,
            ping_timeout=60,
            close_timeout=_CLOSE_TIMEOUT,
            create_connection=self._connection_class,
        )
        ws = stack.enter_context(connecting)
        return ws, stack

    def _backoff(self, failures: int) -> float:
        cap = min(_LONGEST_WAIT, _FIRST_WAIT * 2 ** min(failures, 16))
        return cap * self._random()

    def _pause(self, seconds: float) -> None:
        if self._sleep is not None:
            self._sleep(seconds)
        else:
            self._wake.wait(max(seconds, 0.0))

    def _send(self, op: Mapping[str, Any]) -> None:
        with self._send_lock:
            while True:
                with self._lock:
                    ws, sent = self._ws, self._sent
                if ws is None or self._closed:
                    return
                now = self._clock()
                while sent and now - sent[0] >= _WINDOW_SECONDS:
                    sent.popleft()
                if len(sent) < MAX_MESSAGES:
                    break
                # Wait for the oldest message to leave the window rather than get a 4429.
                # close() wakes this, and then nothing is sent.
                self._pause(_WINDOW_SECONDS - (now - sent[0]))
            try:
                ws.send(json.dumps(op))
            except self._ConnectionClosed:
                # The line just dropped. The read loop sees it too and reconnects, and every
                # subscription goes again then.
                return
            sent.append(self._clock())

    def _drop_socket(self) -> None:
        with self._lock:
            ws, self._ws = self._ws, None
        if ws is not None:
            _quiet_close(ws)


def _quiet_close(ws: Any) -> None:
    try:
        ws.close()
    except Exception:
        pass


def _close_of(e: Any) -> Tuple[int, str]:
    """The close code: the server's, else the one this end sent (websockets closes with
    1009 itself on a frame over its size cap), else 1006 when neither end sent one."""
    for close in (getattr(e, "rcvd", None), getattr(e, "sent", None)):
        if close is not None:
            return int(close.code), close.reason or ""
    return 1006, ""


def _with_reason(meaning: str, reason: str) -> str:
    return f"{meaning} (server said: {reason})" if reason else meaning


def _body_text(response: Any) -> Optional[str]:
    raw = getattr(response, "body", None) or b""
    text = raw.decode("utf-8", errors="replace") if isinstance(raw, (bytes, bytearray)) else str(raw)
    return text or None


def _refused(e: Any) -> OddsFloorError:
    """An HTTP answer to the connect instead of a socket: a 401 for a wrong key, a 503."""
    response = e.response
    status = int(response.status_code)
    text = _body_text(response)
    if 300 <= status < 400:
        return _redirect_refused(status, response.headers.get("Location"), text)
    message = None
    try:
        body = json.loads(text or "")
        if isinstance(body, dict) and isinstance(body.get("error"), str):
            message = body["error"]
    except ValueError:
        pass
    if message is None:
        message = {
            401: "the key was refused before the socket opened",
            503: "the socket service is full this moment: try again",
        }.get(status, f"HTTP {status} on the connect")
    return OddsFloorError(message, status=status, body=text)


def _parse(message: Any) -> Any:
    try:
        if isinstance(message, (bytes, bytearray, memoryview)):
            message = bytes(message).decode("utf-8")
        return json.loads(message)
    except ValueError as e:  # UnicodeDecodeError is a ValueError too
        raise OddsFloorError(f"a frame that wasn't JSON: {message[:200]!r}") from e
