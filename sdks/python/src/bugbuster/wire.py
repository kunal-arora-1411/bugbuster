"""The wire format: what is sent to BugBuster, byte for byte.

It must match the Zod schemas in packages/types. The backend trusts errors without validating
them, so a malformed one is stored wrong or fails the whole request. sdks/contract checks this.
"""

from __future__ import annotations

import json
import logging
import uuid
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from bugbuster.grouping import DropCounts, Group
from bugbuster.logs import LogLine
from bugbuster.routes import RouteDelta

# From the priority ladder in packages/types/src/envelope.ts.
PRIORITY_DEBUG_LOG = 0
PRIORITY_INFO_LOG = 1
PRIORITY_LOG = 3  # warnings and errors
PRIORITY_EXAMPLE = 2
PRIORITY_COUNT = 3
PRIORITY_NEW_ERROR = 9

Item = dict[str, Any]


@dataclass(frozen=True, slots=True)
class Service:
    name: str
    release: str | None
    environment: str


@dataclass(frozen=True, slots=True)
class EventText:
    """An example's text, after redaction and the app's `before_send`."""

    error_type: str
    message: str
    stacktrace: str


@dataclass(frozen=True, slots=True)
class Record:
    """One error's count and example, or one log line, encoded."""

    data: bytes
    count: int  # how many errors or log lines it covers


def build_record(
    group: Group, text: EventText, service: Service, *, sent_at: float, with_example: bool
) -> Record:
    event_id = str(uuid.uuid4()) if with_example else None
    data = encode(_count_item(group, service, sent_at, event_id))
    if event_id is not None:
        data += encode(_example_item(group, text, service, event_id))
    return Record(data, group.count)


def _count_item(group: Group, service: Service, sent_at: float, event_id: str | None) -> Item:
    """How many times an error happened (a "fold delta" in packages/types/src/issue.ts)."""
    payload: Item = {
        "fingerprint": group.fingerprint,
        "windowStart": format_timestamp(group.example.timestamp),
        "windowEnd": format_timestamp(sent_at),
        "count": group.count,
        "userIds": [],
        "endpointCounts": dict(group.endpoints or {}),
        "durationSamplesMs": [],
        "service": service.name,
        "exemplars": [event_id] if event_id else [],
    }
    if service.release:
        payload["release"] = service.release
    if group.causes:
        payload["causedBy"] = dict(group.causes)
    return {
        "type": "fold",
        "priority": PRIORITY_NEW_ERROR if group.is_new else PRIORITY_COUNT,
        "payload": payload,
    }


def _example_item(group: Group, text: EventText, service: Service, event_id: str) -> Item:
    """One full occurrence of an error (an "exemplar" in packages/types/src/event.ts)."""
    example = group.example
    source = example.source
    trace: Item
    if example.trace is not None:
        trace_id, span_id, parent_span_id = example.trace
        trace = {"traceId": trace_id, "spanId": span_id}
        if parent_span_id is not None:
            trace["parentSpanId"] = parent_span_id
    else:
        # Required, so random for an error that happened outside a request.
        trace = {"traceId": uuid.uuid4().hex, "spanId": uuid.uuid4().hex[:16]}
    payload: Item = {
        "eventId": event_id,
        "fingerprint": group.fingerprint,
        "exemplarRole": "first",
        "timestamp": format_timestamp(example.timestamp),
        "type": "message" if example.traceback is None else "exception",
        "trace": trace,
        "service": _service(service),
        "source": {"function": source.function, "file": source.file, "line": source.line},
        "error": {
            "type": text.error_type,
            "message": text.message,
            "stacktrace": text.stacktrace,
        },
    }
    if example.caused_by is not None and example.caused_by != group.fingerprint:
        payload["causedBy"] = example.caused_by
    return {
        "type": "exemplar",
        "priority": PRIORITY_NEW_ERROR if group.is_new else PRIORITY_EXAMPLE,
        "payload": payload,
    }


def _service(service: Service) -> Item:
    return {
        "name": service.name,
        "version": service.release or "0.0.0",
        "environment": service.environment,
    }


def build_log_record(line: LogLine, sequence: int, service: Service) -> Record:
    level, priority = _log_level(line.level)
    payload: Item = {
        "logId": _log_id(line.timestamp, sequence),
        "timestamp": format_timestamp(line.timestamp),
        "level": level,
        "message": line.message,
        "fields": line.fields if line.logger is None else {**line.fields, "logger": line.logger},
    }
    if line.trace is not None:
        payload["trace"] = {"traceId": line.trace[0], "spanId": line.trace[1]}
    payload["service"] = _service(service)
    item = {"type": "log", "priority": priority, "payload": payload}
    return Record(encode(item), count=1)


def build_route_record(route: RouteDelta, service: Service) -> Record:
    """A route's requests in one window (a "route delta" in packages/types/src/route.ts).

    Counts nothing towards what is reported lost if it cannot be sent, as in the Node SDK, which
    counts only log lines and errors."""
    item = {
        "type": "route",
        "priority": PRIORITY_COUNT,
        "payload": {
            "service": _service(service),
            "method": route.method,
            "route": route.route,
            "windowStart": format_timestamp(route.window_start),
            "windowEnd": format_timestamp(route.window_end),
            "count": route.count,
            "statusCounts": route.status_counts,
            "latency": {"buckets": route.buckets, "sumMs": route.sum_ms, "maxMs": route.max_ms},
        },
    }
    return Record(encode(item), count=0)


def _log_level(level: int) -> tuple[str, int]:
    """BugBuster's name for a `logging` level, and its priority."""
    if level >= logging.ERROR:
        return "error", PRIORITY_LOG
    if level >= logging.WARNING:
        return "warn", PRIORITY_LOG
    if level >= logging.INFO:
        return "info", PRIORITY_INFO_LOG
    return "debug", PRIORITY_DEBUG_LOG


def _log_id(timestamp: float, sequence: int) -> str:
    """Sorts by time and then by `sequence`, because the dashboard sorts the lines of one
    millisecond by id. The same format as the Node SDK's (packages/sdk-node/src/worker/log.ts)."""
    return f"{int(timestamp * 1000):012x}-{sequence % 0x1000000:06x}-{uuid.uuid4().hex[-8:]}"


def drops_item(drops: DropCounts) -> Item:
    return {
        "type": "meta",
        "priority": PRIORITY_COUNT,
        "payload": {
            # Only log lines: past the memory cap, errors are grouped, not dropped.
            "droppedBufferFull": drops.buffer_full,
            "droppedQuota": drops.unsent,
            "sampledOut": drops.sampled_out,
            "bufferHighWaterBytes": drops.buffer_high_water_bytes,
            "selfCpuPct": 0,
            "configVersion": 0,
        },
    }


def format_timestamp(seconds: float) -> str:
    # Must end in "Z": the backend rejects Python's own "+00:00" ending.
    moment = datetime.fromtimestamp(seconds, timezone.utc)
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def encode(item: Item) -> bytes:
    # One JSON object per line. json.dumps escapes line breaks and everything outside ASCII;
    # allow_nan=False because Python's NaN is not valid JSON.
    return json.dumps(item, allow_nan=False, separators=(",", ":")).encode("ascii") + b"\n"


def split_into_batches(records: Iterable[Record], max_bytes: int) -> Iterator[list[Record]]:
    """Splits records into requests the backend will accept: it rejects an oversized one whole.

    A record is never split, because the backend learns an error's environment, which email
    alerts filter on, from the example sent alongside its count.
    """
    batch: list[Record] = []
    size = 0
    for record in records:
        if batch and size + len(record.data) > max_bytes:
            yield batch
            batch, size = [], 0
        batch.append(record)
        size += len(record.data)
    if batch:
        yield batch
