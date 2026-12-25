"""Fakes for the HTTP layer. No test here reaches the network except test_live.py."""

from __future__ import annotations

import email.message
import gzip
import io
import json
import urllib.error
from typing import Any, Dict, List, Optional, Tuple

import pytest

from oddsfloor import Client

# Not a key: the shape of one, so a header check has something to compare.
FAKE_KEY = "ofk_test_not_a_real_key"


def headers(values: Optional[Dict[str, str]] = None) -> email.message.Message:
    """Headers the way urllib hands them over: case-insensitive `get`."""
    msg = email.message.Message()
    for name, value in (values or {}).items():
        msg[name] = value
    return msg


class FakeResponse:
    def __init__(self, status: int, raw: bytes, hdrs: email.message.Message) -> None:
        self.status = status
        self.headers = hdrs
        self._raw = raw

    def read(self) -> bytes:
        return self._raw

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *exc: Any) -> None:
        pass


class FakeOpener:
    """Stands in for urllib's opener: keeps every request, answers from a queue."""

    def __init__(self) -> None:
        self.requests: List[Tuple[Any, Any]] = []
        self._answers: List[Any] = []

    def answer(
        self,
        body: Any = None,
        *,
        status: int = 200,
        gzipped: bool = True,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> None:
        raw = body if isinstance(body, bytes) else json.dumps(body if body is not None else {}).encode()
        hdrs = {"Content-Type": "application/json", **(extra_headers or {})}
        if gzipped:
            raw = gzip.compress(raw)
            hdrs["Content-Encoding"] = "gzip"
        self._answers.append((status, raw, headers(hdrs)))

    def fail(self, error: BaseException) -> None:
        self._answers.append(error)

    def open(self, request: Any, timeout: Any = None) -> FakeResponse:
        self.requests.append((request, timeout))
        item = self._answers.pop(0)
        if isinstance(item, BaseException):
            raise item
        status, raw, hdrs = item
        if status >= 300:
            # What urllib does for any status it doesn't follow: raise HTTPError, which
            # carries the status, the headers and the body.
            raise urllib.error.HTTPError(request.full_url, status, "error", hdrs, io.BytesIO(raw))
        return FakeResponse(status, raw, hdrs)

    @property
    def urls(self) -> List[str]:
        return [request.full_url for request, _ in self.requests]


@pytest.fixture
def opener() -> FakeOpener:
    return FakeOpener()


@pytest.fixture
def client(opener: FakeOpener) -> Client:
    c = Client(api_key=FAKE_KEY)
    c._opener = opener  # the one seam: everything above it is the real client
    return c
