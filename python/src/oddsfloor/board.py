"""A local copy of one subscription, kept current from its frames.

Feed it every frame from :meth:`oddsfloor.Client.stream` (``board.apply(frame)``), or
every answer from :meth:`oddsfloor.Client.odds_changes` (``board.apply_answer(answer)``).
A ``snapshot`` (or a full answer) replaces the copy. A ``changes`` frame (or a changes
answer) is applied in the docs' order.

Prices are kept flat, one dict per price, in the shape a ``changes`` frame sends them:
the price's own fields plus where it sits (``event``, ``market``, ``book`` on the odds
channel). Every field the API sends is kept as it came, including ones this version of
the library doesn't know about.
"""

from __future__ import annotations

from typing import Any, Dict, Hashable, Iterable, List, Mapping, Optional, Tuple

Price = Dict[str, Any]

# A price's identity, per channel. The docs' WebSocket section: "To keep your own copy,
# key each price on `event`, `market`, `book`, `outcome`, `player`, `bookPlayer`, `line`
# and `alt` (live: the entry's `book`, `league`, `home`, `away`, `start`, then `market`,
# `outcome`, `player`, `bookPlayer`, `line`)."
#
# The `since` section words the odds key as "`bookPlayer` where it differs from
# `player`". So a price that comes without a `bookPlayer` field is keyed as if its
# `bookPlayer` were its `player`: it's the same price as one that names `bookPlayer`
# equal to `player`, for a move and for a removal (see `_field`). A `bookPlayer` that's
# there, `null` included, is keyed as it came.
_PRICE_KEYS: Dict[str, Tuple[str, ...]] = {
    "odds": ("event", "market", "book", "outcome", "player", "bookPlayer", "line", "alt"),
    "live": ("book", "league", "home", "away", "start", "market", "outcome", "player", "bookPlayer", "line"),
    # The docs give no key for an order book ladder. A ladder carries every field of the
    # odds key except `alt` (ladders have none), and a depth `removed` entry is exactly
    # `event, book, market, outcome, player, bookPlayer, playerId, line`. So a ladder is
    # keyed on the odds key without `alt` (`playerId` left out, as on the odds key).
    "depth": ("event", "market", "book", "outcome", "player", "bookPlayer", "line"),
}

# A live game is one book's game: "One entry per book per game, with that book's own team
# names and start time". Its key is the first five fields of the live price key, which
# every live price and every `scores` entry carries.
_LIVE_GAME_FIELDS = ("book", "league", "home", "away", "start")

# Where a full body nests its prices, per channel. Dropped from the game dicts we keep,
# since the prices live in the flat store and a nested copy would go stale.
_NESTED = {"odds": "markets", "live": "prices", "depth": "ladders"}


def _channel_of(sub: Optional[str]) -> str:
    # The docs: "A `sub` reads `<channel>|<leagues>|<markets>|<books>` (channel `odds`,
    # `live` or `depth`)".
    if not sub:
        raise ValueError("this frame has no `sub`: give the Board a channel")
    return sub.split("|", 1)[0]


class Board:
    """A local copy of one subscription's prices and games.

    ``Board()`` takes the ``sub`` of the first ``snapshot`` it's given and from then on
    applies only frames for that ``sub``. ``Board(sub)`` binds to one ``sub`` up front
    (you get it in the ``subscribed`` frame). ``Board(channel="odds")`` is for REST
    answers, which carry no ``sub``.

    Read it with :meth:`games`, :meth:`prices` and :meth:`price`. They return the dicts
    the board holds: treat them as read-only. A board isn't thread-safe; apply and read
    from one thread.
    """

    def __init__(self, sub: Optional[str] = None, *, channel: Optional[str] = None) -> None:
        if channel is not None and channel not in _PRICE_KEYS:
            raise ValueError(f"unknown channel {channel!r}: the docs name odds, live and depth")
        if sub is not None and channel is not None and _channel_of(sub) != channel:
            raise ValueError(f"sub {sub!r} isn't on the {channel!r} channel")
        self.sub = sub
        self.channel = channel or (_channel_of(sub) if sub is not None else None)
        #: True once a snapshot or a full answer has been loaded.
        self.loaded = False
        #: ``serverNow`` of the last frame or answer applied.
        self.server_now: Any = None
        #: The last full body's top-level fields other than its games (``count``,
        #: ``unavailable``, ``feeds``, ``version``...), as of that body: changes don't move them.
        self.meta: Dict[str, Any] = {}
        self._games: Dict[Hashable, Dict[str, Any]] = {}
        self._prices: Dict[Tuple[Any, ...], Price] = {}
        # Each game's price keys, so a game can be dropped with "every price they had"
        # without scanning the whole board. A dict, used as an ordered set.
        self._by_game: Dict[Hashable, Dict[Tuple[Any, ...], None]] = {}

    # ---- feeding it -----------------------------------------------------------------

    def apply(self, frame: Mapping[str, Any]) -> bool:
        """Apply one socket frame. Returns True when it changed the copy.

        Frames that aren't ``snapshot`` or ``changes``, and frames for another ``sub``,
        are ignored. So is a ``changes`` frame before the first ``snapshot``: the docs say
        the first frame for a subscription is the full answer, and changes without it
        would build a partial copy.
        """
        kind = frame.get("type")
        if kind not in ("snapshot", "changes"):
            return False
        sub = frame.get("sub")
        if self.sub is None:
            if kind != "snapshot":
                return False
            channel = _channel_of(sub) if sub else self.channel
            if channel is None:
                raise ValueError("this frame has no `sub`: give the Board a channel")
            if self.channel is not None and channel != self.channel:
                return False  # a snapshot for another channel than the one asked for
            self.sub, self.channel = sub, channel
        elif sub != self.sub:
            return False
        if kind == "snapshot":
            # The docs: "`snapshot`: first, and again whenever we resend the whole board
            # (replace your copy)". Its `data` is the body of the matching GET.
            self.load(frame.get("data") or {})
        else:
            if not self.loaded:
                return False
            self.apply_changes(frame)
        if "serverNow" in frame:
            self.server_now = frame["serverNow"]
        return True

    def apply_answer(self, answer: Mapping[str, Any]) -> None:
        """Apply one answer from ``GET /v1/feed/odds?league=``, with or without ``since``.

        The docs: a full answer (``"full": true``, or ``"version": null``, or no ``since``
        at all) is the whole league: "Replace your copy with it." A changes answer
        (``"full": false``) is applied in the docs' order.
        """
        if self.channel is None:
            self.channel = "odds"
        if answer.get("full") is False:
            if not self.loaded:
                raise ValueError("a changes answer needs a full one first: ask with since=0")
            self.apply_changes(answer)
        else:
            self.load(answer)

    def load(self, data: Mapping[str, Any]) -> None:
        """Replace the copy with a full body: a ``snapshot``'s ``data``, or the body of
        ``GET /v1/feed/odds?league=``, ``GET /v1/feed/live`` or ``GET /v1/feed/depth?league=``."""
        channel = self._need_channel()
        self._games, self._prices, self._by_game = {}, {}, {}
        nested = _NESTED[channel]
        if channel == "live":
            # `{ serverNow, count, games: [ { book, league, event, home, away, start,
            # readAt, ageMs, score?, prices: [...] } ] }`. Each price is kept with the six
            # fields of its entry a live `changes` price carries: book, league, event,
            # home, away, start.
            for entry in data.get("games") or []:
                game = {k: v for k, v in entry.items() if k != nested}
                self._games[self._game_key_of(game)] = game
                where = {f: entry.get(f) for f in ("book", "league", "event", "home", "away", "start")}
                for price in entry.get(nested) or []:
                    self._put_price({**where, **price})
        else:
            # Odds: `events: [ { ...event, markets: [ { market, books: [ { book, prices } ] } ] } ]`.
            # Depth: `events: [ { ...event, ladders: [ {...ladder} ] } ]`.
            for event in data.get("events") or []:
                event_id = event.get("id")
                self._games[event_id] = {k: v for k, v in event.items() if k != nested}
                if channel == "odds":
                    for market in event.get("markets") or []:
                        for book in market.get("books") or []:
                            for price in book.get("prices") or []:
                                self._put_price(
                                    {"event": event_id, "market": market.get("market"), "book": book.get("book"), **price}
                                )
                else:
                    for ladder in event.get(nested) or []:
                        self._put_price({"event": event_id, **ladder})
        self.meta = {k: v for k, v in data.items() if k not in ("events", "games")}
        if "serverNow" in data:
            self.server_now = data["serverNow"]
        self.loaded = True

    def apply_changes(self, changes: Mapping[str, Any]) -> None:
        """Apply one ``changes`` frame (or a ``"full": false`` answer), in the docs' order.

        The docs' `since` section: "1. `events.removed` 2. `removed` 3. `prices`
        4. `events.added`", and on the socket: "**Apply `removed` before `prices`** in
        every `changes` frame." Live `scores` go last: they touch games, not prices.
        """
        channel = self._need_channel()
        events = changes.get("events") or {}
        # `events` is the odds channel's (the docs' table gives none on live, where a game
        # is one book's game, not one of our events). Depth games are our events too, so
        # an `events` there would apply the same way.
        if self.channel != "live":
            # 1. "drop those games and every price they had."
            for event_id in events.get("removed") or []:
                self._drop_game(event_id)
        # 2. "drop each of those prices." The docs: a merged frame "can name a price in
        # `removed` that you never saw (it came and went while you were behind): ignore it."
        for entry in changes.get("removed") or []:
            self._drop_price(entry)
        # 3. "add each one, or replace the one you hold with the same identity."
        for entry in changes.get("prices") or []:
            self._put_price(entry)
        if self.channel != "live":
            # 4. "add those games. All their prices are already in `prices`. [...] a game
            # you already hold can come here again on its own: its start time or its
            # names changed. Replace the game, keep its prices."
            for event in events.get("added") or []:
                self._games[event.get("id")] = {k: v for k, v in event.items() if k != _NESTED[channel]}
        else:
            # Live: "`scores`: `[ { book, league, event, home, away, start, score } ]` for
            # games whose score changed or that just appeared (`score` is `null` when the
            # book gives none)".
            for entry in changes.get("scores") or []:
                key = self._game_key_of(entry)
                game = self._games.get(key)
                if game is None:
                    self._games[key] = dict(entry)
                else:
                    game.update(entry)
        if "serverNow" in changes:
            self.server_now = changes["serverNow"]

    # ---- reading it -----------------------------------------------------------------

    def games(self, **match: Any) -> List[Dict[str, Any]]:
        """Every game held, in the order it arrived, whose fields equal ``match``.

        Odds and depth: one dict per game, the event as the API sent it, without its
        nested ``markets`` or ``ladders`` (``board.games(id="ev_...")``). Live: one dict per
        book per game, as the API sent it, without ``prices`` (``board.games(event="ev_...")``).

        The docs don't say when a book's game leaves the live channel (there's no
        ``events`` list there), so a live game stays until the next snapshot, even once
        its last price is removed.
        """
        return [g for g in self._games.values() if _matches(g, match)]

    def prices(self, **match: Any) -> List[Price]:
        """Every price held (a whole ladder on depth) whose fields equal ``match``.

        Use the API's own field names: ``board.prices(event="ev_...", market="spread",
        book="fanduel")``. A field given as ``None`` matches a ``null`` (``player=None``).
        """
        keys = _PRICE_KEYS[self._need_channel()]
        if all(k in match for k in keys):
            price = self._prices.get(self._price_key(match))
            return [price] if price is not None and _matches(price, match) else []
        game = self._game_key_from_match(match)
        if game is not None:
            pool: Iterable[Price] = (self._prices[k] for k in self._by_game.get(game, ()))
        else:
            pool = self._prices.values()
        return [p for p in pool if _matches(p, match)]

    def price(self, **match: Any) -> Optional[Price]:
        """The one price that matches, or ``None``.

        Raises ``LookupError`` when more than one matches, rather than pick one: name more
        of the line (``line``, ``alt``, ``player``, ``bookPlayer``).
        """
        found = self.prices(**match)
        if len(found) > 1:
            raise LookupError(f"{len(found)} prices match {match!r}: name more of the line")
        return found[0] if found else None

    # ---- inside -----------------------------------------------------------------------

    def _need_channel(self) -> str:
        if self.channel is None:
            raise ValueError("this Board has no channel yet: apply a snapshot, or give channel=")
        if self.channel not in _PRICE_KEYS:
            raise ValueError(f"unknown channel {self.channel!r}: the docs name odds, live and depth")
        return self.channel

    def _price_key(self, entry: Mapping[str, Any]) -> Tuple[Any, ...]:
        return tuple(_field(entry, k) for k in _PRICE_KEYS[self.channel])  # type: ignore[index]

    def _game_key_of(self, entry: Mapping[str, Any]) -> Hashable:
        """The game a price, a scores entry or a live game dict belongs to."""
        if self.channel == "live":
            return tuple(entry.get(k) for k in _LIVE_GAME_FIELDS)
        return entry.get("event")

    def _game_key_from_match(self, match: Mapping[str, Any]) -> Optional[Hashable]:
        if self.channel == "live":
            if all(k in match for k in _LIVE_GAME_FIELDS):
                return tuple(match[k] for k in _LIVE_GAME_FIELDS)
            return None
        return match.get("event")

    def _put_price(self, entry: Price) -> None:
        key = self._price_key(entry)
        game = self._game_key_of(entry)
        self._prices[key] = entry
        self._by_game.setdefault(game, {})[key] = None
        if self.channel == "live" and game not in self._games:
            # The live channel has no `events` list: a book's game first shows up in a
            # price (or a `scores` entry), and every live price carries its game's fields.
            self._games[game] = {f: entry.get(f) for f in ("book", "league", "event", "home", "away", "start")}

    def _drop_price(self, entry: Mapping[str, Any]) -> None:
        key = self._price_key(entry)
        if self._prices.pop(key, None) is None:
            return
        game = self._game_key_of(entry)
        held = self._by_game.get(game)
        if held is not None:
            held.pop(key, None)
            if not held:
                del self._by_game[game]

    def _drop_game(self, event_id: Hashable) -> None:
        self._games.pop(event_id, None)
        for key in self._by_game.pop(event_id, {}):
            self._prices.pop(key, None)


def _field(entry: Mapping[str, Any], name: str) -> Any:
    # A price without `bookPlayer` has the book printing the player as `player` reads.
    if name == "bookPlayer" and "bookPlayer" not in entry:
        return entry.get("player")
    return entry.get(name)


def _matches(entry: Mapping[str, Any], match: Mapping[str, Any]) -> bool:
    return all(_field(entry, k) == v for k, v in match.items())
