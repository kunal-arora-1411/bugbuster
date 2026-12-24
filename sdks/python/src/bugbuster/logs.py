"""Ordinary log lines, sent one by one when the app asks for them with `capture_logs`."""

from __future__ import annotations

import logging
import re
import threading
from dataclasses import dataclass, field, replace
from typing import Any

from bugbuster.redact import redact

# As in packages/types/src/log.ts.
MAX_LOG_MESSAGE_CHARS = 8 * 1024
# Rough memory cost of one line, beyond its text. Only has to be good enough for the cap.
BASE_LINE_BYTES = 300

_LEVELS = {
    "DEBUG": logging.DEBUG,
    "INFO": logging.INFO,
    "WARNING": logging.WARNING,
    "ERROR": logging.ERROR,
}

# Web servers and HTTP clients log whole URLs, and what follows the "?" is the user's data.
_QUERY_RE = re.compile(r'\?[^\s"?=]{1,64}=[^\s"]{0,8192}')


def parse_level(capture_logs: bool | str) -> int | None:
    """The lowest level to send, or None to send no log lines."""
    if capture_logs is False:
        return None
    level = _LEVELS.get("INFO" if capture_logs is True else str(capture_logs).upper())
    if level is None:
        raise ValueError(f"capture_logs must be True, False, or one of {', '.join(_LEVELS)}")
    return level


@dataclass(frozen=True, slots=True)
class LogLine:
    timestamp: float
    level: int
    logger: str | None  # None for the SDK's own request lines
    message: str
    fields: dict[str, Any]
    fields_chars: int = 0  # about how many characters the fields take, from copying them
    # The trace id and span id of the request it was logged in, if any.
    trace: tuple[str, str] | None = None
    redacted: bool = False  # made by the SDK with private data already taken out

    @property
    def approx_bytes(self) -> int:
        return BASE_LINE_BYTES + len(self.message) + self.fields_chars


@dataclass(slots=True)
class LogBuffer:
    """The log lines waiting to be sent. Thread-safe, and capped in bytes."""

    max_bytes: int
    _lines: list[LogLine] = field(default_factory=list)
    _used_bytes: int = 0
    # Held only to update the fields above, never during I/O.
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def add(self, line: LogLine) -> bool:
        """False if there is no room for it."""
        size = line.approx_bytes
        with self._lock:
            if self._used_bytes + size > self.max_bytes:
                return False
            self._lines.append(line)
            self._used_bytes += size
            return True

    @property
    def used_bytes(self) -> int:
        return self._used_bytes

    def drain(self) -> list[LogLine]:
        with self._lock:
            lines, self._lines, self._used_bytes = self._lines, [], 0
        return lines


def redact_line(line: LogLine) -> LogLine:
    if line.redacted:
        return line
    message = _redact_value(line.message)[:MAX_LOG_MESSAGE_CHARS]
    return replace(line, message=message, fields=_redact_value(line.fields))


def redact_text(text: str) -> str:
    """What redact_line does to each piece of text in a line."""
    return redact(_QUERY_RE.sub("?[redacted]", text))


def _redact_value(value: Any) -> Any:
    if isinstance(value, str):
        return redact(_QUERY_RE.sub("?[redacted]", value))
    if isinstance(value, dict):
        return {redact(key): _redact_value(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_redact_value(item) for item in value]
    return value
