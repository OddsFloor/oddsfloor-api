"""Python client for the OddsFloor odds API: https://oddsfloorapi.com/api-docs

    from oddsfloor import Client
    client = Client()  # reads ODDSFLOOR_KEY
    print(client.odds("nba", markets="moneyline")["events"])

Keep your key server-side. Don't put it in a web page or a public repo.

The REST client needs nothing beyond the standard library. The WebSocket stream needs
the extra: ``pip install "oddsfloor[stream]"``.
"""

from ._version import __version__
from .board import Board
from .client import DEFAULT_BASE_URL, Client
from .errors import OddsFloorError
from .poller import OddsPoller
from .stream import Stream

__all__ = [
    "Board",
    "Client",
    "DEFAULT_BASE_URL",
    "OddsFloorError",
    "OddsPoller",
    "Stream",
    "__version__",
]
