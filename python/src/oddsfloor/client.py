"""The REST client. Standard library only: urllib for the request, gzip for the body.

Every method is one route of the public docs (https://oddsfloorapi.com/api-docs) and
returns the API's JSON exactly as it came, as plain dicts and lists, so a field we add
later reaches you without a new release of this library.

Keep your key server-side. Don't put it in a web page or a public repo.
"""

from __future__ import annotations

import gzip
import http.client
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import TYPE_CHECKING, Any, Dict, Iterable, Mapping, Optional, Sequence, Union

from ._version import __version__
from .errors import OddsFloorError, _redirect_refused

if TYPE_CHECKING:  # only for the annotations: these modules load when they're used
    from .poller import OddsPoller
    from .stream import Stream

DEFAULT_BASE_URL = "https://api.oddsfloor.com"

# One league, book or market, or several: "nba" or ["nba", "nhl"].
Names = Union[str, Sequence[str]]

# Query params the docs don't name yet, sent as given: {"name": "value"}.
Extra = Optional[Mapping[str, Any]]

# Used only when an error body has no `error` sentence (the docs say every error body
# carries one). Each line is the docs' own Errors table.
_STATUS_MEANINGS = {
    400: "a required param is missing, or a param's value isn't allowed",
    401: "no key, a wrong key, a replaced or revoked key, a key that's turned off, or a key past its end date",
    403: "a part of the feed that isn't on your key",
    404: "no such event, or no such route",
    405: "a method other than GET",
    409: "the game has started (in-play prices are on /v1/feed/live)",
    429: "over your per-minute limit",
    503: "that game, or the feed, couldn't be read this moment. Try again",
}

# The docs: "Your 300 a minute is counted from your first request: the minute starts
# then, and resets 60 seconds later." So a `retry-after` never needs to be longer.
_MAX_RETRY_AFTER = 60.0


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse redirects. urllib would follow one with our headers, key included, to
    whatever host it names. The API doesn't redirect, so a 3xx surfaces as an error."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        return None


class Client:
    """A client for the OddsFloor odds API.

    ``api_key`` falls back to the ``ODDSFLOOR_KEY`` environment variable. Keep your key
    server-side: this library is for your server, never for a web page.

    ``timeout`` is the seconds a request may wait with no bytes arriving (for the answer
    to start, or between two parts of it). Each call opens its own connection.

    With ``retry_on_429`` (the default), a ``429`` is waited out once, for the seconds its
    ``retry-after`` gives (60 at most), and asked again, so a call can block up to 60
    seconds. Turn it off to get the ``429`` at once.

    Every route method also takes ``extra``: query params the docs add after this release,
    sent as given (``extra={"name": "value"}``). The params a method names are checked, so
    a typo raises instead of quietly asking for something else.

    >>> client = Client()  # reads ODDSFLOOR_KEY
    >>> client.odds("nba", markets="moneyline")["events"]
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: str = DEFAULT_BASE_URL,
        timeout: float = 30,
        retry_on_429: bool = True,
    ) -> None:
        key = api_key if api_key is not None else os.environ.get("ODDSFLOOR_KEY")
        key = (key or "").strip()
        if not key:
            raise OddsFloorError(
                "no API key: pass api_key=... or set ODDSFLOOR_KEY in the environment"
            )
        self._api_key = key
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.retry_on_429 = retry_on_429
        self._headers = {
            # The docs: "your key in the `x-api-key` header".
            "x-api-key": key,
            "Accept": "application/json",
            # The docs: "Send `Accept-Encoding: gzip`, since a whole league with props is
            # tens of MB before it's compressed." urllib doesn't decode it, so we do.
            "Accept-Encoding": "gzip",
            "User-Agent": f"oddsfloor-python/{__version__}",
        }
        self._opener = urllib.request.build_opener(_NoRedirect())

    def __repr__(self) -> str:
        # Never the key itself.
        return f"Client(base_url={self.base_url!r})"

    # ---- routes, in the order the docs list them ----------------------------------

    def me(self, *, extra: Extra = None) -> Dict[str, Any]:
        """``GET /v1/feed/me``: your key's name, last four characters, limits and end date."""
        return self._get("/v1/feed/me", extra=extra)

    def books(self, *, extra: Extra = None) -> Dict[str, Any]:
        """``GET /v1/feed/books``: every book served in the last 7 days, key and name."""
        return self._get("/v1/feed/books", extra=extra)

    def leagues(self, *, extra: Extra = None) -> Dict[str, Any]:
        """``GET /v1/feed/leagues``: leagues on the board right now, with game counts."""
        return self._get("/v1/feed/leagues", extra=extra)

    def events(
        self, league: Optional[Names] = None, *, status: Optional[str] = None, extra: Extra = None
    ) -> Dict[str, Any]:
        """``GET /v1/feed/events``: games with id, league, start, teams and status.

        ``status`` is ``"upcoming"``, ``"started"`` or ``"all"`` (the API's default).
        """
        return self._get(
            "/v1/feed/events", {"league": _names(league, "league"), "status": _one(status, "status")}, extra
        )

    def odds(
        self,
        league: Names,
        *,
        markets: Optional[Names] = None,
        books: Optional[Names] = None,
        stamps: Optional[bool] = None,
        names: Optional[bool] = None,
        links: Optional[bool] = None,
        state: Optional[str] = None,
        since: Union[int, str, None] = None,
        extra: Extra = None,
    ) -> Dict[str, Any]:
        """``GET /v1/feed/odds?league=``: current prices for every upcoming game in a league.

        ``stamps``, ``names`` and ``links`` are sent as ``1`` when true. ``state`` is a US
        state's two-letter code for the links (the API builds them for New Jersey without
        one). ``since`` is ``0`` for a full league plus a ``version``, then the ``version``
        you got; :meth:`odds_changes` keeps it for you.
        """
        return self._get(
            "/v1/feed/odds",
            {
                "league": _names(league, "league", required=True),
                "markets": _names(markets, "markets"),
                "books": _names(books, "books"),
                "stamps": _flag(stamps, "stamps"),
                "names": _flag(names, "names"),
                "links": _flag(links, "links"),
                "state": _one(state, "state"),
                "since": None if since is None else str(since),
            },
            extra,
        )

    def event_odds(
        self,
        event_id: str,
        *,
        markets: Optional[Names] = None,
        books: Optional[Names] = None,
        stamps: Optional[bool] = None,
        names: Optional[bool] = None,
        state: Optional[str] = None,
        extra: Extra = None,
    ) -> Dict[str, Any]:
        """``GET /v1/feed/odds/{eventId}``: one upcoming game, every market and line.

        Every price adds ``prevAmerican``, ``openAmerican`` and ``link`` (this route sends
        links without asking). A game that has started raises a ``409``: use :meth:`live`.
        """
        return self._get(
            "/v1/feed/odds/" + _path(event_id),
            {
                "markets": _names(markets, "markets"),
                "books": _names(books, "books"),
                "stamps": _flag(stamps, "stamps"),
                "names": _flag(names, "names"),
                "state": _one(state, "state"),
            },
            extra,
        )

    def history(
        self,
        event_id: str,
        *,
        markets: Optional[Names] = None,
        books: Optional[Names] = None,
        limit: Optional[int] = None,
        extra: Extra = None,
    ) -> Dict[str, Any]:
        """``GET /v1/feed/history/{eventId}``: the prices stored for one game, oldest first.

        ``limit`` keeps the newest N (the API's default is 5000, its max 50000).
        """
        return self._get(
            "/v1/feed/history/" + _path(event_id),
            {
                "markets": _names(markets, "markets"),
                "books": _names(books, "books"),
                "limit": None if limit is None else str(int(limit)),
            },
            extra,
        )

    def live(
        self,
        league: Optional[Names] = None,
        *,
        books: Optional[Names] = None,
        markets: Optional[Names] = None,
        stamps: Optional[bool] = None,
        links: Optional[bool] = None,
        state: Optional[str] = None,
        extra: Extra = None,
    ) -> Dict[str, Any]:
        """``GET /v1/feed/live``: in-play prices, one entry per book per game.

        Match a game across books on its ``event``, not on team names (they're the book's).
        """
        return self._get(
            "/v1/feed/live",
            {
                "league": _names(league, "league"),
                "books": _names(books, "books"),
                "markets": _names(markets, "markets"),
                "stamps": _flag(stamps, "stamps"),
                "links": _flag(links, "links"),
                "state": _one(state, "state"),
            },
            extra,
        )

    def scores(
        self, league: Optional[Names] = None, *, event_id: Optional[Names] = None, extra: Extra = None
    ) -> Dict[str, Any]:
        """``GET /v1/feed/scores`` (add-on): live score and clock, by our event ids.

        ``event_id`` is sent as the docs' ``eventId`` and can be one id or several.
        Note: ``serverNow`` on this route is an ISO time, not epoch ms.
        """
        return self._get(
            "/v1/feed/scores", {"league": _names(league, "league"), "eventId": _names(event_id, "event_id")}, extra
        )

    def injuries(
        self, league: Optional[Names] = None, *, team: Optional[str] = None, extra: Extra = None
    ) -> Dict[str, Any]:
        """``GET /v1/feed/injuries`` (add-on): every injury report that isn't cleared.

        ``team`` is one team's name, as in ``"Atlanta Hawks"`` (the docs take one, not a list).
        Note: ``serverNow`` on this route is an ISO time, not epoch ms.
        """
        return self._get("/v1/feed/injuries", {"league": _names(league, "league"), "team": _one(team, "team")}, extra)

    def depth(
        self,
        league: Optional[Names] = None,
        *,
        event_id: Optional[str] = None,
        markets: Optional[Names] = None,
        books: Optional[Names] = None,
        extra: Extra = None,
    ) -> Dict[str, Any]:
        """Exchange order books. ``depth(league)`` calls ``GET /v1/feed/depth?league=``;
        ``depth(event_id=...)`` calls ``GET /v1/feed/depth/{eventId}``. Give one of the two.

        ``books`` can be ``novig``, ``prophetx`` and ``kalshi``. The one-game route raises a
        ``409`` for a game that has started.
        """
        if (league is None) == (event_id is None):
            raise ValueError("depth() takes league for a league's order books or event_id for one game: give one of them")
        params = {"markets": _names(markets, "markets"), "books": _names(books, "books")}
        if event_id is not None:
            return self._get("/v1/feed/depth/" + _path(event_id), params, extra)
        return self._get("/v1/feed/depth", {"league": _names(league, "league", required=True), **params}, extra)

    def uptime(self, books: Optional[Names] = None, *, extra: Extra = None) -> Dict[str, Any]:
        """``GET /v1/feed/uptime``: each book's feed uptime, now, 1 hour, 24 hours, 7 days."""
        return self._get("/v1/feed/uptime", {"books": _names(books, "books")}, extra)

    # ---- helpers on top of the routes ---------------------------------------------

    def odds_changes(
        self,
        league: Names,
        *,
        markets: Optional[Names] = None,
        books: Optional[Names] = None,
        stamps: Optional[bool] = None,
        names: Optional[bool] = None,
        links: Optional[bool] = None,
        state: Optional[str] = None,
        extra: Extra = None,
        interval: float = 1.0,
    ) -> "OddsPoller":
        """Poll one league by ``since``, keeping the ``version`` for you.

        Iterate it to get each answer as it comes: the first is a full league, then only
        what changed. Hand each one to :meth:`oddsfloor.Board.apply_answer` to keep a copy.
        See :class:`oddsfloor.OddsPoller`.
        """
        from .poller import OddsPoller

        return OddsPoller(
            self,
            league,
            markets=markets,
            books=books,
            stamps=stamps,
            names=names,
            links=links,
            state=state,
            extra=extra,
            interval=interval,
        )

    def stream(
        self,
        subscriptions: Union[Mapping[str, Any], Iterable[Mapping[str, Any]]],
        *,
        reconnect: bool = True,
    ) -> "Stream":
        """Open the WebSocket and yield every frame for ``subscriptions`` as a dict.

        Needs the extra: ``pip install "oddsfloor[stream]"``. ``subscriptions`` is one
        subscribe op or a list of them, written the way the docs write them, for example
        ``{"league": "nba", "markets": ["moneyline"]}`` or ``{"channel": "live"}``.
        See :class:`oddsfloor.Stream`.
        """
        from .stream import Stream

        return Stream(
            self._api_key,
            _ws_url(self.base_url),
            subscriptions,
            open_timeout=self.timeout,
            reconnect=reconnect,
        )

    # ---- the HTTP layer -----------------------------------------------------------

    def _get(
        self, path: str, params: Optional[Mapping[str, Optional[str]]] = None, extra: Extra = None
    ) -> Dict[str, Any]:
        url = self.base_url + path
        query = _query(_with_extra(params or {}, extra))
        if query:
            url += "?" + query
        waited = False
        while True:
            status, headers, raw = self._fetch(url)
            if 200 <= status < 300:
                return _parse_json(status, raw)
            error = _error(status, headers, raw)
            # The docs: "429: over your per-minute limit. `retry-after` says how many
            # seconds until your minute resets." So wait that long once and ask again. A
            # second 429, or one without the header, is raised. Nothing else is retried.
            if status == 429 and self.retry_on_429 and not waited and error.retry_after is not None:
                time.sleep(error.retry_after)
                waited = True
                continue
            raise error

    def _fetch(self, url: str) -> "tuple[int, Any, bytes]":
        try:
            request = urllib.request.Request(url, headers=self._headers, method="GET")
            with self._opener.open(request, timeout=self.timeout) as response:
                status, headers, raw = response.status, response.headers, response.read()
        except urllib.error.HTTPError as e:  # a 3xx, 4xx or 5xx: still an answer, with a body
            try:
                raw = e.read()
            except Exception:
                raw = b""
            finally:
                e.close()  # it holds the connection open until it's closed or collected
            return e.code, e.headers, _decode(e.code, e.headers, raw)
        except (urllib.error.URLError, http.client.HTTPException, OSError) as e:
            # No answer at all, or one cut off: timeouts, refused connections, a dropped body.
            reason = getattr(e, "reason", e)
            raise OddsFloorError(f"no answer from {self.base_url}: {reason}") from e
        except ValueError as e:
            # A URL urllib won't send, like a base_url without https:// in front.
            raise OddsFloorError(f"couldn't send a request to {url}: {e}") from e
        return status, headers, _decode(status, headers, raw)


def _names(value: Optional[Names], name: str, required: bool = False) -> Optional[str]:
    """One name, or several joined with commas, the way the docs write `nba,nhl`. Spaces
    around each name are trimmed, and empty ones dropped."""
    if value is None:
        if required:
            raise ValueError(f"{name} is required")
        return None
    items = value.split(",") if isinstance(value, str) else [str(v) for v in value]
    items = [item.strip() for item in items]
    items = [item for item in items if item]
    if not items:
        # An empty list would read as "every book" (or market) to the API, the opposite of
        # what an empty list usually means in your code. Say so instead.
        raise ValueError(f"{name} is empty: leave it out to get every one")
    return ",".join(items)


def _one(value: Optional[str], name: str) -> Optional[str]:
    """A param the docs give one value (`team`, `state`, `status`), never a comma list."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise TypeError(f"{name} is one value, as a string, not {value!r}")
    text = value.strip()
    if not text:
        raise ValueError(f"{name} is empty: leave it out")
    return text


def _flag(value: Any, name: str) -> Optional[str]:
    """The docs take these as `1`. Off is left out, as the docs' "Without it" reads."""
    if value is None or value is False or (type(value) is int and value == 0):
        return None
    if value is True or (type(value) is int and value == 1):
        return "1"
    # A string like "0" is truthy, and used to go out as `1`.
    raise TypeError(f"{name} is True or False, not {value!r}")


def _with_extra(params: Mapping[str, Optional[str]], extra: Extra) -> Mapping[str, Optional[str]]:
    """The method's own params, then `extra`: params the docs add after this release, sent
    as given. A name the method already sent is refused, so nothing goes out twice."""
    if extra is None:
        return params
    if not isinstance(extra, Mapping):
        raise TypeError("extra is a dict of query params, as in extra={'name': 'value'}")
    merged = dict(params)
    for name, value in extra.items():
        if not isinstance(name, str) or not name:
            raise TypeError(f"a name in extra is a string, not {name!r}")
        if merged.get(name) is not None:
            raise ValueError(f"{name} is given twice: as an argument and in extra")
        if value is None:
            continue
        if isinstance(value, bool) or not isinstance(value, (str, int, float)):
            raise TypeError(f"extra[{name!r}] goes out as given, so it's a string or a number, not {value!r}")
        merged[name] = str(value)
    return merged


def _path(event_id: str) -> str:
    if not event_id:
        raise ValueError("event_id is required")
    return urllib.parse.quote(str(event_id), safe="")


def _query(params: Mapping[str, Optional[str]]) -> str:
    pairs = [(k, v) for k, v in params.items() if v is not None]
    # Commas stay as they are (`markets=moneyline,spread`, as the docs write it). Spaces
    # become %20 and a `+` in a market name (`points+rebounds`) becomes %2B, so neither
    # can be read as the other.
    return urllib.parse.urlencode(pairs, safe=",", quote_via=urllib.parse.quote)


def _decode(status: int, headers: Any, raw: bytes) -> bytes:
    encoding = (headers.get("Content-Encoding") if headers is not None else None) or ""
    if "gzip" in encoding.lower():
        try:
            return gzip.decompress(raw)
        except (OSError, EOFError) as e:
            raise OddsFloorError(f"the response said gzip but didn't decode: {e}", status=status) from e
    return raw


def _parse_json(status: int, raw: bytes) -> Dict[str, Any]:
    text = raw.decode("utf-8", errors="replace")
    try:
        return json.loads(text)  # type: ignore[no-any-return]
    except ValueError as e:
        raise OddsFloorError("the response wasn't JSON", status=status, body=text) from e


def _error(status: int, headers: Any, raw: bytes) -> OddsFloorError:
    text = raw.decode("utf-8", errors="replace")
    if 300 <= status < 400:
        return _redirect_refused(status, headers.get("Location") if headers is not None else None, text)
    message: Optional[str] = None
    try:
        body = json.loads(text)
        # The docs: "Every error body carries `error`, a sentence saying what happened".
        if isinstance(body, dict) and isinstance(body.get("error"), str):
            message = body["error"]
    except ValueError:
        pass
    if message is None:
        message = _STATUS_MEANINGS.get(status, f"HTTP {status}")
    retry_after = _retry_after(headers) if status == 429 else None
    return OddsFloorError(message, status=status, body=text, retry_after=retry_after)


def _retry_after(headers: Any) -> Optional[float]:
    value = headers.get("Retry-After") if headers is not None else None
    if value is None:
        return None
    try:
        seconds = float(value)
    except ValueError:
        return None
    return min(max(seconds, 0.0), _MAX_RETRY_AFTER)


def _ws_url(base_url: str) -> str:
    """The docs' socket is wss://api.oddsfloor.com/v1/feed/ws: the same host as REST."""
    if base_url.startswith("https://"):
        return "wss://" + base_url[len("https://") :] + "/v1/feed/ws"
    if base_url.startswith("http://"):
        return "ws://" + base_url[len("http://") :] + "/v1/feed/ws"
    return base_url + "/v1/feed/ws"
