"""The request being handled, if any: its trace id, method, path and route.

Set by the middleware (middleware.py) for as long as a request is handled, so that an error or a
log line captured meanwhile is stamped with the request's trace id, as in the Node SDK
(packages/sdk-node/src/context.ts and trace-propagation.ts). A `contextvars` variable, so it
follows the request into the threads and asyncio tasks that frameworks run it in.
"""

from __future__ import annotations

import os
import random
import re
from collections.abc import Callable
from contextvars import ContextVar
from typing import Any

# As in packages/types/src/route.ts.
UNMATCHED_ROUTE = "<unmatched>"

_TRACEPARENT_RE = re.compile(r"([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})")
_W3C_TRACE_ID_RE = re.compile(r"[0-9a-f]{32}")

# An X-Request-Id is adopted only if it looks like an id, not arbitrary text.
_REQUEST_ID_RE = re.compile(r"[A-Za-z0-9._:-]{1,128}")
# What a fingerprint looks like in an X-BB-Cause header; anything else there is ignored.
_CAUSE_RE = re.compile(r"fp_[0-9a-f]{16}")
_ZEROS_32 = "0" * 32
_ZEROS_16 = "0" * 16

# Ids do not need to be secret, only unique, so they come from a generator of our own: much
# faster than the system's random source, and drawing from it leaves the app's `random` alone.
# Reseeded in a forked child, or every Gunicorn worker would hand out the same ids.
_ids = random.Random()
if hasattr(os, "register_at_fork"):  # there is no fork on Windows
    os.register_at_fork(after_in_child=_ids.seed)

RouteOf = Callable[[Any], "str | None"]


class RequestContext:
    """One request, from when the middleware sees it until its response is sent."""

    __slots__ = (
        "captured",
        "downstream_cause",
        "duration_ms",
        "ended_ns",
        "fingerprint",
        "method",
        "parent_span_id",
        "path",
        "route",
        "route_of",
        "source",
        "span_id",
        "started_ns",
        "status",
        "timestamp",
        "trace_id",
    )

    def __init__(
        self,
        trace_id: str,
        span_id: str,
        parent_span_id: str | None,
        method: str,
        path: str,
        route_of: RouteOf | None,
        source: Any,
        started_ns: int,
    ) -> None:
        self.trace_id = trace_id
        self.span_id = span_id
        self.parent_span_id = parent_span_id  # set only when a traced service called this one
        self.method = method
        self.path = path  # without the query string
        # The framework's route template, found by `route_of(source)` once the framework has
        # matched one; None until then. `source` is let go of when the request ends.
        self.route: str | None = None
        self.route_of = route_of
        self.source = source
        self.started_ns = started_ns
        # Whether an error or message was reported during the request (its request line is then
        # kept in grouped mode), and the fingerprint of its first error, recorded even when that
        # error is sampled out. An error, not a message: it is what an X-BB-Cause header names,
        # and a 5xx with none is reported as a HandledHttpError.
        self.captured = False
        self.fingerprint: str | None = None
        # The issue a service this one called failed with (its X-BB-Cause), if one did.
        self.downstream_cause: str | None = None
        # When the last of the response's body was sent, if the middleware saw it: Starlette runs
        # a response's background tasks after that, and they are not the request's time.
        self.ended_ns = 0
        # Set when the request ends.
        self.status = 0
        self.duration_ms = 0.0
        self.timestamp = 0.0

    def matched_route(self) -> str | None:
        """The route template, such as "/orders/{order_id}", or None if none matched (yet)."""
        route = self.route
        if route is None and self.route_of is not None:
            try:
                route = self.route_of(self.source)
            except Exception:  # an app's own routing objects are not ours to trust
                route = None
            self.route = route
        return route

    def endpoint(self) -> str | None:
        """What an error's count is broken down by: "GET /orders/{order_id}"."""
        route = self.matched_route()
        return None if route is None else f"{self.method} {route}"


current: ContextVar[RequestContext | None] = ContextVar("bugbuster_request", default=None)


def new_ids() -> tuple[str, str]:
    """A new trace id (32 hex) and span id (16 hex), in W3C form, never all zeros."""
    while True:
        bits = f"{_ids.getrandbits(192):048x}"
        trace_id, span_id = bits[:32], bits[32:]
        if trace_id != _ZEROS_32 and span_id != _ZEROS_16:
            return trace_id, span_id


def start(
    method: str,
    path: str,
    traceparent: str | None,
    request_id: str | None,
    route_of: RouteOf | None,
    source: Any,
    started_ns: int,
) -> RequestContext:
    """A request's context. Continues the caller's trace when the request carries one: its
    `traceparent` first, then its `X-Request-Id`. Otherwise starts a new trace."""
    trace_id, span_id = new_ids()
    parent_span_id = None
    if traceparent is not None:
        parent = _parse_traceparent(traceparent)
        if parent is not None:
            trace_id, parent_span_id = parent
            request_id = None
    if request_id is not None:
        request_id = request_id.strip()
        if _REQUEST_ID_RE.fullmatch(request_id):
            trace_id = request_id
    return RequestContext(
        trace_id, span_id, parent_span_id, method, path, route_of, source, started_ns
    )


def trace_headers() -> dict[str, str]:
    """Headers that pass the current request's trace on to a service it calls, so that the
    other service's errors and log lines join this request's. Empty outside a request.

    A `traceparent` when the trace id is in W3C form, as every trace the SDK starts is; else an
    `X-Request-Id`, so that the other service ends up with the same trace id.
    """
    request = current.get()
    if request is None:
        return {}
    trace_id = request.trace_id
    if _W3C_TRACE_ID_RE.fullmatch(trace_id) and trace_id != _ZEROS_32:
        return {"traceparent": f"00-{trace_id}-{request.span_id}-01"}
    return {"x-request-id": trace_id} if _REQUEST_ID_RE.fullmatch(trace_id) else {}


def note_downstream_response(response: Any) -> None:
    """Tells BugBuster how a call to another service went: if it failed with a 5xx naming its
    error in an X-BB-Cause header, the errors this request reports from then on are linked to it.

    Takes a response from requests, httpx, aiohttp or urllib. Does nothing outside a request, or
    for any other response. Never raises.
    """
    try:
        request = current.get()
        if request is None or response is None:
            return
        status = _status_of(response)
        if status is None or status < 500:
            return
        cause = _cause_of(getattr(response, "headers", None))
        if cause is not None:
            request.downstream_cause = cause
    except Exception:  # a strange response object must never break the app's request
        pass


def _status_of(response: Any) -> int | None:
    for name in ("status_code", "status", "code"):
        status = getattr(response, name, None)
        if isinstance(status, int):
            return status
    return None


def _cause_of(headers: Any) -> str | None:
    if headers is None:
        return None
    value = None
    if isinstance(headers, dict):  # a plain dict does not ignore case
        for name, item in headers.items():
            if isinstance(name, str) and name.lower() == "x-bb-cause":
                value = item
    else:
        value = headers.get("X-BB-Cause")
    if isinstance(value, (list, tuple)):
        value = value[0] if value else None
    if isinstance(value, bytes):
        value = value.decode("latin-1")
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value if _CAUSE_RE.fullmatch(value) else None


def _parse_traceparent(header: str) -> tuple[str, str] | None:
    match = _TRACEPARENT_RE.fullmatch(header.strip().lower())
    if match is None:
        return None
    version, trace_id, span_id, _ = match.groups()
    if version == "ff" or trace_id == _ZEROS_32 or span_id == _ZEROS_16:
        return None
    return trace_id, span_id
