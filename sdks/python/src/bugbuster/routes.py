"""Request logs: a line per request, or grouped per route, as `log_requests` asks.

The same as the Node SDK's packages/sdk-node/src/worker/routes.ts. Grouped, each route gets, per
window, a count, its status codes and a latency histogram (a "route delta" in
packages/types/src/route.ts), and full lines are sent only for the requests worth reading: every
one that failed, every slow one, and each route's first, last and slowest few.

Everything here runs on the background thread. The app's thread only queues the finished request.
"""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass, field
from typing import Any

from bugbuster.context import UNMATCHED_ROUTE, RequestContext

# As in packages/types/src/route.ts.
LATENCY_BUCKETS_PER_DOUBLING = 4
MIN_LATENCY_BUCKET = -27
MAX_ROUTES_PER_WINDOW = 1_000
ROUTE_OVERFLOW = "<other>"
DEFAULT_SLOW_REQUEST_MS = 1_000.0
ROUTE_SLOWEST_KEPT = 3


def latency_bucket(ms: float) -> int:
    """The histogram bucket a duration falls in: bucket i holds (2^((i-1)/4), 2^(i/4)] ms."""
    if not ms > 0:
        return MIN_LATENCY_BUCKET
    return max(MIN_LATENCY_BUCKET, math.ceil(math.log2(ms) * LATENCY_BUCKETS_PER_DOUBLING))


def status_level(status: int) -> int:
    """5xx is an error, 4xx a warning, anything else info."""
    if status >= 500:
        return logging.ERROR
    if status >= 400:
        return logging.WARNING
    return logging.INFO


def request_line(
    request: RequestContext, path: str, kept: str | None = None
) -> tuple[int, str, dict[str, Any]]:
    """A request's log line: its level, message and fields. The same whether it is written as the
    request ends or picked as an example when the window ends, so that the two read alike.

    `path`: the request's path, with private data taken out. Nothing else in it can hold any.
    """
    fields: dict[str, Any] = {
        "method": request.method,
        "path": path,
        "status": request.status,
        "durationMs": request.duration_ms,
    }
    route = request.route
    if route is not None and route != UNMATCHED_ROUTE:
        fields["route"] = route
    if kept is not None:
        fields["kept"] = kept
    message = f"{request.method} {path} {request.status} {_ms(request.duration_ms)}ms"
    return status_level(request.status), message, fields


def _ms(duration: float) -> str:
    """As JavaScript prints a number: 12 rather than 12.0."""
    return str(int(duration)) if duration == int(duration) else str(duration)


@dataclass(slots=True)
class _Route:
    method: str
    route: str
    window_start: float
    count: int = 0
    status_counts: dict[int, int] = field(default_factory=dict)
    buckets: dict[int, int] = field(default_factory=dict)
    sum_ms: float = 0.0
    max_ms: float = 0.0
    first: RequestContext | None = None
    last: RequestContext | None = None
    slowest: list[RequestContext] = field(default_factory=list)  # slowest first


@dataclass(slots=True)
class RouteDelta:
    method: str
    route: str
    window_start: float
    window_end: float
    count: int
    status_counts: dict[str, int]
    buckets: dict[str, int]
    sum_ms: float
    max_ms: float


class RouteTable:
    """The window's requests, per route. Only the background thread uses it.

    Bounded: past MAX_ROUTES_PER_WINDOW routes in one window, new routes are counted together.
    """

    def __init__(self, max_routes: int = MAX_ROUTES_PER_WINDOW) -> None:
        self._routes: dict[tuple[str, str], _Route] = {}
        self._max_routes = max_routes

    def __len__(self) -> int:
        return len(self._routes)

    def record(self, request: RequestContext, logged: bool) -> None:
        """`logged`: its full line has been sent already, so it must not also be an example."""
        route_name = request.route or UNMATCHED_ROUTE
        key = (request.method, route_name)
        entry = self._routes.get(key)
        if entry is None:
            if len(self._routes) >= self._max_routes:
                key = ("*", ROUTE_OVERFLOW)
                entry = self._routes.get(key)
            if entry is None:
                entry = _Route(key[0], key[1], window_start=request.timestamp)
                self._routes[key] = entry

        duration = request.duration_ms
        entry.count += 1
        entry.status_counts[request.status] = entry.status_counts.get(request.status, 0) + 1
        bucket = latency_bucket(duration)
        entry.buckets[bucket] = entry.buckets.get(bucket, 0) + 1
        entry.sum_ms += duration
        if duration > entry.max_ms:
            entry.max_ms = duration

        if logged:
            return
        if entry.first is None:
            entry.first = request
        entry.last = request
        slowest = entry.slowest
        if len(slowest) < ROUTE_SLOWEST_KEPT or duration > slowest[-1].duration_ms:
            at = len(slowest)
            while at > 0 and slowest[at - 1].duration_ms < duration:
                at -= 1
            slowest.insert(at, request)
            del slowest[ROUTE_SLOWEST_KEPT:]

    def drain(self, now: float) -> tuple[list[RouteDelta], list[tuple[RequestContext, str]]]:
        """The window's routes, and the example requests whose lines to send, with why each was
        kept. The table starts a new window empty."""
        deltas: list[RouteDelta] = []
        examples: list[tuple[RequestContext, str]] = []
        for entry in self._routes.values():
            deltas.append(
                RouteDelta(
                    method=entry.method,
                    route=entry.route,
                    window_start=entry.window_start,
                    window_end=max(now, entry.window_start),
                    count=entry.count,
                    status_counts={str(code): n for code, n in entry.status_counts.items()},
                    buckets={str(bucket): n for bucket, n in entry.buckets.items()},
                    sum_ms=round(entry.sum_ms, 3),
                    max_ms=entry.max_ms,
                )
            )
            # Each request at most once, in the first role that applies.
            picked: set[int] = set()
            candidates: list[tuple[RequestContext | None, str]] = [
                (request, "slowest") for request in entry.slowest
            ]
            candidates += [(entry.first, "first"), (entry.last, "last")]
            for request, kept in candidates:
                if request is not None and id(request) not in picked:
                    picked.add(id(request))
                    examples.append((request, kept))
        self._routes = {}
        return deltas, examples
