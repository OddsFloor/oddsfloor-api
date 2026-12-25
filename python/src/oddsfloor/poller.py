"""Polling one league by `since`, the docs' "Only what changed" section.

The contract, in the docs' words: "Ask once with `since=0` and you get the full league
plus a `version`. Send that `version` back as `since` and you get only what changed after
it, plus a new `version`. Keep going. When we can't answer by what changed, you get the
full league with `"version": null`". This class does the bookkeeping and nothing else:
it hands you each answer untouched.
"""

from __future__ import annotations

import time
from typing import TYPE_CHECKING, Any, Dict, Iterator, Mapping, Optional

if TYPE_CHECKING:
    from .client import Client, Names


def _freeze(value: Any) -> Any:
    # A list you change later would change the params between asks, and the docs say a
    # `version` belongs to the params it was made with. So keep our own copy.
    if value is None or isinstance(value, (str, bool, int)):
        return value
    return tuple(value)


class OddsPoller:
    """Ask ``GET /v1/feed/odds?league=`` again and again, sending back the ``version``.

    ``poll()`` asks once. Iterating asks every ``interval`` seconds (measured from the
    start of one ask to the start of the next) and yields every answer:

    - ``answer["full"]`` true (or no ``full`` field): a full league. Replace your copy.
    - ``answer["full"]`` false: only what changed. Apply it in the docs' order
      (:meth:`oddsfloor.Board.apply_answer` does).

    Errors aren't retried here: an :class:`oddsfloor.OddsFloorError` ends the loop, and
    the poller keeps its ``version``, so iterating it again carries on from where it was.

    ``links=True`` works, but the docs say "`links=1` with `since` is answered whole with
    `"version": null` today", so every ask is then a full league. The docs also say
    repeating a league odds request within 1 second can return the same body, which is
    why ``interval`` defaults to 1 second.
    """

    def __init__(
        self,
        client: "Client",
        league: "Names",
        *,
        markets: Optional["Names"] = None,
        books: Optional["Names"] = None,
        stamps: Optional[bool] = None,
        names: Optional[bool] = None,
        links: Optional[bool] = None,
        state: Optional[str] = None,
        extra: Optional[Mapping[str, Any]] = None,
        interval: float = 1.0,
    ) -> None:
        self._client = client
        self._league = _freeze(league)
        # The docs: "Keep every other param the same from one ask to the next."
        self._params: Dict[str, Any] = {
            "markets": _freeze(markets),
            "books": _freeze(books),
            "stamps": stamps,
            "names": names,
            "links": links,
            "state": state,
            "extra": None if extra is None else dict(extra),
        }
        self.interval = interval
        #: The newest ``version`` we were given, or ``None`` when the next ask is ``since=0``.
        self.version: Optional[str] = None

    def poll(self) -> Dict[str, Any]:
        """Ask once and return the answer as it came."""
        since = 0 if self.version is None else self.version
        answer = self._client.odds(self._league, since=since, **self._params)
        # A string is the next `since`. `null` means "Ask with `since=0` next time". The
        # docs also say "always keep the newest one", even when nothing changed.
        self.version = answer.get("version")
        return answer

    def __iter__(self) -> Iterator[Dict[str, Any]]:
        while True:
            started = time.monotonic()
            yield self.poll()
            left = self.interval - (time.monotonic() - started)
            if left > 0:
                time.sleep(left)
