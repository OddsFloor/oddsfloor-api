"""The one error class every part of the library raises."""

from __future__ import annotations

from typing import Optional


class OddsFloorError(Exception):
    """Everything the library raises about a call: an answer the API refused, a request that
    got no answer, an answer that wasn't JSON, a socket that closed for good.

    Attributes:
        status: the HTTP status (``302``, ``401``, ``403``, ``429``...), or ``None`` when
            there wasn't one (no key given, a network failure or a timeout, a socket close).
            A ``200`` whose body isn't JSON carries ``200``.
        message: the API's own ``error`` sentence when the body had one, otherwise ours.
        body: the raw response body as text, or ``None``.
        retry_after: on a ``429``, the seconds the ``retry-after`` header gave, else ``None``.
        close_code: on a socket close we don't reconnect from (``1008``, ``1009``,
            ``4401``, ``4408``, ``4429``...), the close code, else ``None``.

    A network failure or a timeout keeps the error it came from as ``__cause__``.
    """

    def __init__(
        self,
        message: str,
        *,
        status: Optional[int] = None,
        body: Optional[str] = None,
        retry_after: Optional[float] = None,
        close_code: Optional[int] = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.body = body
        self.retry_after = retry_after
        self.close_code = close_code

    def __str__(self) -> str:
        if self.status is not None:
            return f"{self.status}: {self.message}"
        if self.close_code is not None:
            return f"socket closed {self.close_code}: {self.message}"
        return self.message


def _redirect_refused(status: int, location: Optional[str], body: Optional[str] = None) -> OddsFloorError:
    """A 3xx, on a REST call or on the socket's connect. The API doesn't redirect, and a
    redirect followed would carry the key in its headers to the host it names. So it's
    never followed: it's raised, and nothing is sent to that host."""
    where = f"redirected to {location}" if location else "a redirect with no location"
    return OddsFloorError(f"{where}: not followed, so your key isn't sent anywhere else", status=status, body=body)
