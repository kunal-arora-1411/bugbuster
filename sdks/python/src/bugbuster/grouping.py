"""Counts repeats of the same error, so a storm of them is sent as one record with a count.

Unlike the Node SDK, which queues every error and groups them when it sends, this groups them as
they happen. A queued Python error keeps alive every local variable in its traceback, so a storm
would hold thousands of requests in memory; here a repeat costs one addition.
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from traceback import TracebackException

from bugbuster.stack import Frame

# Fingerprints remembered as already seen by this process. Past it, the memory starts over.
MAX_SEEN_FINGERPRINTS = 10_000
# The group for every new error that arrives once memory is full, as in the Node SDK's fold.ts.
OVERFLOW_FINGERPRINT = "__coarsened__"
# Rough memory cost of one example, beyond its text. Only has to be good enough for the cap.
BASE_EXAMPLE_BYTES = 2048
BYTES_PER_FRAME = 512
# Endpoints and causes counted per error per window, as MAX_CAUSES_PER_DELTA in packages/types.
# Past it, new ones are not counted: the error still is.
MAX_ENDPOINTS_PER_GROUP = 100
MAX_CAUSES_PER_GROUP = 16


@dataclass(slots=True)
class Example:
    """One full occurrence of an error, kept to show what it looked like."""

    timestamp: float
    error_type: str
    message: str
    source: Frame
    # None when a message was reported rather than an exception. Not yet turned into text: that
    # reads source files, so it waits for the background thread.
    traceback: TracebackException | None
    # The logger it was reported through and what that log line said, if it was logged.
    logger: str | None = None
    log_message: str | None = None
    # The request it happened in: trace id, span id and the caller's span id, if any.
    trace: tuple[str, str, str | None] | None = None
    # The issue another service failed with earlier in that request (its X-BB-Cause).
    caused_by: str | None = None

    @property
    def approx_bytes(self) -> int:
        size = BASE_EXAMPLE_BYTES + len(self.message) + len(self.log_message or "")
        link = self.traceback
        while link is not None:
            size += BYTES_PER_FRAME * len(link.stack)
            link = link.__cause__ or link.__context__
        return size


@dataclass(slots=True)
class Group:
    """Every occurrence of one error since the last send."""

    fingerprint: str
    example: Example
    is_new: bool  # this process has not seen this error before
    count: int = 1
    # Occurrences per endpoint ("GET /orders/{order_id}") and per cause, for those in a request.
    endpoints: dict[str, int] | None = None
    causes: dict[str, int] | None = None

    def count_one(self, endpoint: str | None, cause: str | None) -> None:
        self.count += 1
        self.note(endpoint, cause)

    def note(self, endpoint: str | None, cause: str | None) -> None:
        if endpoint is not None:
            self.endpoints = _count_in(self.endpoints, endpoint, MAX_ENDPOINTS_PER_GROUP)
        if cause is not None and cause != self.fingerprint:
            self.causes = _count_in(self.causes, cause, MAX_CAUSES_PER_GROUP)


def _count_in(counts: dict[str, int] | None, key: str, limit: int) -> dict[str, int]:
    if counts is None:
        return {key: 1}
    if key in counts:
        counts[key] += 1
    elif len(counts) < limit:
        counts[key] = 1
    return counts


@dataclass(slots=True)
class DropCounts:
    """What could not be reported, so partial counts are never passed off as complete."""

    unsent: int = 0
    buffer_full: int = 0
    sampled_out: int = 0
    buffer_high_water_bytes: int = 0

    def add(self, other: DropCounts) -> None:
        self.unsent += other.unsent
        self.buffer_full += other.buffer_full
        self.sampled_out += other.sampled_out
        self.buffer_high_water_bytes = max(
            self.buffer_high_water_bytes, other.buffer_high_water_bytes
        )


@dataclass(slots=True)
class GroupTable:
    """The errors waiting to be sent. Thread-safe, and capped in bytes.

    Past the cap, errors not yet in the table are counted together, in one overflow group.
    """

    max_bytes: int
    _groups: dict[str, Group] = field(default_factory=dict)
    _drops: DropCounts = field(default_factory=DropCounts)
    _used_bytes: int = 0
    _seen: set[str] = field(default_factory=set)
    # Held only to update the fields above, never during I/O.
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def record(
        self,
        fingerprint: str,
        make_example: Callable[[], Example],
        endpoint: str | None = None,
        cause: str | None = None,
    ) -> None:
        """`endpoint` and `cause`: those of the request it happened in, if any."""
        if self._count_repeat(fingerprint, endpoint, cause):
            return

        # Built outside the lock: it calls the error's own __str__, which is the app's code.
        example = make_example()
        size = example.approx_bytes

        with self._lock:
            group = self._find_group(fingerprint)
            if group is not None:  # another thread got here first
                group.count_one(endpoint, cause)
                return
            if self._used_bytes + size > self.max_bytes:
                fingerprint = OVERFLOW_FINGERPRINT
            is_new = fingerprint not in self._seen
            if len(self._seen) >= MAX_SEEN_FINGERPRINTS:
                self._seen.clear()
            self._seen.add(fingerprint)
            group = Group(fingerprint, example, is_new)
            group.note(endpoint, cause)
            self._groups[fingerprint] = group
            self._used_bytes += size
            self._drops.buffer_high_water_bytes = max(
                self._drops.buffer_high_water_bytes, self._used_bytes
            )

    def _count_repeat(self, fingerprint: str, endpoint: str | None, cause: str | None) -> bool:
        with self._lock:
            group = self._find_group(fingerprint)
            if group is None:
                return False
            group.count_one(endpoint, cause)
            return True

    def _find_group(self, fingerprint: str) -> Group | None:
        # Once there is an overflow group, the table is full.
        return self._groups.get(fingerprint) or self._groups.get(OVERFLOW_FINGERPRINT)

    def drain(self) -> tuple[list[Group], DropCounts]:
        """Takes everything recorded so far, leaving the table empty."""
        with self._lock:
            groups, drops = list(self._groups.values()), self._drops
            self._groups, self._drops, self._used_bytes = {}, DropCounts(), 0
        return groups, drops

    def add_drops(self, drops: DropCounts) -> None:
        with self._lock:
            self._drops.add(drops)
