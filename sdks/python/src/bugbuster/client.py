"""The public functions, and the client behind them.

The rule everything here follows: whatever goes wrong inside the SDK, the app carries on.
"""

from __future__ import annotations

import atexit
import contextlib
import itertools
import logging
import os
import random
import sys
import threading
import time
from collections import deque
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from traceback import TracebackException
from urllib.parse import urlsplit

from bugbuster import context, wire
from bugbuster.context import UNMATCHED_ROUTE, RequestContext
from bugbuster.fields import copy_fields_sized
from bugbuster.formatting import MAX_MESSAGE_CHARS, BeforeSend, format_example
from bugbuster.grouping import DropCounts, Example, Group, GroupTable
from bugbuster.guard import capturing, is_capturing
from bugbuster.listeners import Logged, Uninstall, error_being_handled
from bugbuster.listeners import loguru as loguru_listener
from bugbuster.listeners import stdlib as stdlib_listener
from bugbuster.listeners import uncaught as uncaught_listener
from bugbuster.logs import (
    MAX_LOG_MESSAGE_CHARS,
    LogBuffer,
    LogLine,
    parse_level,
    redact_line,
    redact_text,
)
from bugbuster.routes import DEFAULT_SLOW_REQUEST_MS, RouteTable, request_line, status_level
from bugbuster.stack import (
    MAX_FRAMES,
    Frame,
    caller_frame,
    compute_fingerprint,
    frames_of_error,
    set_in_app_modules,
    source_of,
)
from bugbuster.transport import (
    EXIT_TIMEOUT_SECONDS,
    AgentTransport,
    HttpTransport,
    Transport,
    TransportError,
)
from bugbuster.workers import call_at_server_stop, call_at_worker_exit

DEFAULT_AGENT_SOCKET = "/var/run/bugbuster/agent.sock"
FLUSH_INTERVAL_SECONDS = 5.0
# Log lines go out more often than errors, which are counted over the longer window: a busy app's
# lines would otherwise fill their buffer between two sends. As in the Node SDK.
LOG_FLUSH_INTERVAL_SECONDS = 1.0
MAX_BUFFER_BYTES = 8 * 1024 * 1024
MAX_LOG_BUFFER_BYTES = 4 * 1024 * 1024
MAX_BATCH_BYTES = 512 * 1024
# Log lines waiting past this are sent at once, without waiting for the next second.
LOG_SEND_NOW_BYTES = MAX_BATCH_BYTES
# How long the backend's "stop sending me examples of this error" lasts (packages/types).
SUPPRESSION_SECONDS = 10 * 60
# The error type the Node SDK gives a reported message that is not an exception.
MESSAGE_TYPE = "Message"
# How long the same error object counts as the same failure. Long enough for an app and then its
# framework to log it; not forever, because an app may raise one object again and again.
SAME_FAILURE_SECONDS = 60.0
# Finished requests waiting for the background thread, with `log_requests`. Past the first number
# it is woken at once; past the second, requests are dropped and counted.
REQUESTS_WAKE_AT = 10_000
MAX_WAITING_REQUESTS = 100_000

_CAPTURED_MARK = "__bugbuster_captured_at__"
# Where a 5xx that nothing reported is said to come from. Fixed, as in the Node SDK, so that the
# same failing route is one issue whatever the SDK's version.
_RESPOND_FRAME = Frame("respond", "bugbuster/middleware", 1, in_app=True)
# The default of a `request` argument: the request being handled now, if any.
_NOT_GIVEN: RequestContext | None = RequestContext("", "", None, "", "", None, None, 0)


@dataclass(frozen=True, slots=True)
class Options:
    service: wire.Service
    ignore_loggers: tuple[str, ...] = ()
    capture_log_messages: bool = False
    log_level: int | None = None  # the lowest level of log line to send, or None for none
    include_messages: bool = True
    before_send: BeforeSend | None = None
    debug: bool = False
    # Request logs, for requests the middleware sees: None, "line" for a line per request, or
    # "group" for counts per route with lines only for some requests.
    log_requests: str | None = None
    request_lines: bool = True  # False: no lines, only the counts per route
    ignore_paths: frozenset[str] = frozenset()
    slow_request_ms: float = DEFAULT_SLOW_REQUEST_MS
    cause_header: bool = True


class Client:
    def __init__(self, options: Options, transport: Transport) -> None:
        self._options = options
        self._transport = transport
        self._listeners: list[Uninstall] = []
        self._stopping = threading.Event()
        self._log_sequence = itertools.count()
        self._start_fresh()

    def _start_fresh(self) -> None:
        """Everything that must not be shared with a parent process. See `after_fork`."""
        self._table = GroupTable(MAX_BUFFER_BYTES)
        self._logs = LogBuffer(MAX_LOG_BUFFER_BYTES)
        # Finished requests, appended by the app's threads and taken by the background thread.
        self._requests: deque[RequestContext] = deque()
        self._routes = RouteTable()
        self._thread: threading.Thread | None = None
        self._thread_lock = threading.Lock()
        self._flush_lock = threading.Lock()
        self._wake = threading.Event()  # wakes the background thread before its time
        # Set by the backend's directives.
        self._sample_rate = 1.0
        self._log_sample_rate = 1.0
        self._suppressed_until: dict[str, float] = {}
        self._paused_until = 0.0

    def after_fork(self) -> None:
        """A forked child has its parent's memory but not its threads, and any lock the parent
        held at that moment stays locked for good. Gunicorn and Celery workers are forked.

        What is waiting in the parent is dropped here, because the parent sends it itself.
        """
        if not self._stopping.is_set():
            self._stopping = threading.Event()
            self._start_fresh()
            self._transport.after_fork()

    def listen(self) -> None:
        level = logging.ERROR
        if self._options.log_level is not None:
            level = min(level, self._options.log_level)
        for listener in (stdlib_listener, loguru_listener):
            uninstall = listener.install(self.capture_logged, level)
            if uninstall is not None:
                self._listeners.append(uninstall)
        self._listeners.append(uncaught_listener.install(self.capture_exception))

    # -- Capturing. Runs on the app's own threads, so it must be quick and must never raise. --

    def capture_exception(
        self,
        error: BaseException,
        caller: Frame | None = None,
        request: RequestContext | None = _NOT_GIVEN,
    ) -> None:
        self._capture(error, frame=caller, request=request)

    def capture_message(self, message: str, caller: Frame | None = None) -> None:
        self._capture(None, frame=caller, get_message=lambda: message)

    def capture_logged(self, logged: Logged) -> None:
        options = self._options
        if self._is_ignored(logged.logger):
            return
        if options.log_level is not None and logged.level >= options.log_level:
            self._capture_line(logged)
        if logged.level >= logging.ERROR:
            error = logged.error if logged.error is not None else error_being_handled()
            # Without an exception it is only a log line and not an error, as in the Node SDK.
            if error is not None or options.capture_log_messages:
                self._capture(
                    error,
                    frame=logged.frame,
                    get_message=logged.get_message,
                    logger=logged.logger,
                )

    def _is_ignored(self, logger: str) -> bool:
        return any(
            logger == name or logger.startswith(name + ".") for name in self._options.ignore_loggers
        )

    def _capture(
        self,
        error: BaseException | None,
        *,
        frame: Frame | None,
        get_message: Callable[[], str] | None = None,
        logger: str | None = None,
        error_type: str | None = None,
        request: RequestContext | None = _NOT_GIVEN,
    ) -> None:
        if is_capturing() or self._stopping.is_set():
            return
        try:
            with capturing():
                if request is _NOT_GIVEN:
                    request = context.current.get()
                if request is not None:
                    # Before anything can skip it: whatever happens to it, the request reported it.
                    request.captured = True
                if error is not None and not _mark_captured(error):
                    return
                # The request's first error is fingerprinted even if it is sampled out, so the
                # X-BB-Cause header names it and not a HandledHttpError that is never sent.
                first_error = (
                    request is not None and error is not None and request.fingerprint is None
                )
                sampled_out = random.random() >= self._sample_rate
                if sampled_out and not first_error:
                    self._table.add_drops(DropCounts(sampled_out=1))
                    return

                # An error that was created but never raised has no traceback of its own.
                frames = frames_of_error(error) if error is not None else []
                if not frames and frame is not None:
                    frames = [frame]
                if error_type is None:
                    error_type = _type_name(error) if error is not None else MESSAGE_TYPE
                fingerprint = compute_fingerprint(error_type, frames, self._options.service.name)
                if first_error and request is not None:
                    request.fingerprint = fingerprint
                if sampled_out:
                    self._table.add_drops(DropCounts(sampled_out=1))
                    return
                endpoint = cause = None
                trace = None
                if request is not None:
                    endpoint = request.endpoint()
                    cause = request.downstream_cause  # now: a later failure did not cause this
                    trace = (request.trace_id, request.span_id, request.parent_span_id)

                def make_example() -> Example:
                    text = get_message()[:MAX_MESSAGE_CHARS] if get_message is not None else ""
                    return Example(
                        timestamp=time.time(),
                        error_type=error_type,
                        message=text if error is None else _message_of(error),
                        source=source_of(frames),
                        traceback=None if error is None else _summarize(error),
                        logger=logger,
                        log_message=text,
                        trace=trace,
                        caused_by=cause,
                    )

                self._table.record(fingerprint, make_example, endpoint, cause)
                self._ensure_thread()
        except Exception as problem:
            self._debug(f"could not capture an error: {problem!r}")

    def _capture_line(self, logged: Logged) -> None:
        if is_capturing() or self._stopping.is_set():
            return
        try:
            with capturing():
                # Only when asked to: an app that seeds `random` may log between its own draws.
                if self._log_sample_rate < 1 and random.random() >= self._log_sample_rate:
                    self._table.add_drops(DropCounts(sampled_out=1))
                    return

                fields = logged.get_fields()
                if logged.error is not None:
                    error = logged.error
                    fields = {**fields, "error": f"{_type_name(error)}: {_message_of(error)}"}
                copied, chars = copy_fields_sized(fields) if fields else ({}, 0)
                request = context.current.get()
                line = LogLine(
                    timestamp=logged.timestamp,
                    level=logged.level,
                    logger=logged.logger,
                    message=logged.get_message()[:MAX_LOG_MESSAGE_CHARS],
                    fields=copied,
                    fields_chars=chars,
                    trace=None if request is None else (request.trace_id, request.span_id),
                )
                if not self._logs.add(line):
                    self._table.add_drops(DropCounts(buffer_full=1))
                self._ensure_thread()
                if self._logs.used_bytes >= LOG_SEND_NOW_BYTES:
                    self._wake.set()  # a batch is waiting: send it now rather than lose lines
        except Exception as problem:
            self._debug(f"could not capture a log line: {problem!r}")

    def finish_request(self, request: RequestContext, status: int) -> None:
        """Called by the middleware once a request's response has been sent. Runs on the app's
        thread, for every request, so it only takes note: the rest waits for the background."""
        try:
            ended_ns = request.ended_ns or time.perf_counter_ns()
            request.status = status
            request.duration_ms = (ended_ns - request.started_ns + 50_000) // 100_000 / 10
            request.timestamp = time.time()
            request.matched_route()
            request.route_of = request.source = None  # the request's objects can go now
            options = self._options
            ignored = request.path in options.ignore_paths
            # A 5xx that no error was reported for. Not a message: that is not the failure.
            if status >= 500 and request.fingerprint is None and not ignored:
                self._capture_unreported(request)
            if options.log_requests is None or ignored:
                return
            if self._stopping.is_set():
                return
            waiting = self._requests
            if len(waiting) >= MAX_WAITING_REQUESTS:
                self._table.add_drops(DropCounts(buffer_full=1))
                return
            waiting.append(request)
            self._ensure_thread()
            if len(waiting) == REQUESTS_WAKE_AT:
                self._wake.set()
        except Exception as problem:
            self._debug(f"could not record a request: {problem!r}")

    def _capture_unreported(self, request: RequestContext) -> None:
        """A 5xx response that nothing reported an error for, as the Node SDK does: an app may
        answer 500 without raising or logging anything. Grouped by method and route."""
        route = request.route or UNMATCHED_ROUTE
        message = f"HTTP {request.status}: {request.method} {route}"
        self._capture(
            None,
            frame=_RESPOND_FRAME,
            get_message=lambda: message,
            error_type=f"HandledHttpError:{request.method}:{route}",
            request=request,
        )

    def answering_5xx(self, request: RequestContext, handling: BaseException | None) -> None:
        """Called by the middleware as a 5xx response starts. A 5xx sent from an `except` block,
        as Starlette sends one for an HTTPException or an exception handler's answer, is about
        that error: it is reported now, if the request has reported no error of its own, whoever
        the caller is, so the same failure is always the same issue. Not on an ignored path,
        such as a health check that answers 503 on purpose."""
        if (
            request.fingerprint is None
            and isinstance(handling, Exception)
            and request.path not in self._options.ignore_paths
        ):
            self.capture_exception(handling, request=request)

    def cause_of(self, request: RequestContext) -> str | None:
        """What an X-BB-Cause response header names for a request answered with a 5xx: the first
        error it reported, else the 5xx itself, as finish_request will report it. None if no
        header should be sent: only a caller that sent a traceparent is told."""
        if not self._options.cause_header or request.parent_span_id is None:
            return None
        if request.fingerprint is not None:
            return request.fingerprint
        if request.path in self._options.ignore_paths:
            return None  # its 5xx is not reported, so there is no issue to name
        route = request.matched_route() or UNMATCHED_ROUTE
        error_type = f"HandledHttpError:{request.method}:{route}"
        return compute_fingerprint(error_type, [_RESPOND_FRAME], self._options.service.name)

    # -- Sending. Runs on the background thread. --

    def _ensure_thread(self) -> None:
        """Starts the background thread, once there is something to send rather than at `init()`: a
        server may fork its workers in between, and threads do not survive that."""
        if self._thread is not None and self._thread.is_alive():
            return
        with self._thread_lock:
            if self._thread is None or not self._thread.is_alive():
                thread = threading.Thread(target=self._run, name="bugbuster", daemon=True)
                thread.start()
                self._thread = thread
                call_at_server_stop(_at_server_stop)

    def _run(self) -> None:
        """Sends errors every 5 seconds, and log lines every second or as soon as a batch's
        worth is waiting."""
        stopping, wake = self._stopping, self._wake
        errors_due = time.monotonic() + FLUSH_INTERVAL_SECONDS
        while not stopping.is_set():
            wait = errors_due - time.monotonic()
            if self._options.log_level is not None or self._options.log_requests is not None:
                wait = min(wait, LOG_FLUSH_INTERVAL_SECONDS)
            wake.wait(max(wait, 0.0))
            wake.clear()
            if stopping.is_set():
                break
            if time.monotonic() >= errors_due:
                self.flush()
                errors_due = time.monotonic() + FLUSH_INTERVAL_SECONDS
            else:
                self.flush(logs_only=True)
        self.flush()

    def flush(self, max_wait: float = -1, *, logs_only: bool = False) -> None:
        """Sends everything captured so far, or only the log lines. Never raises, but can take
        most of a minute.

        If another thread is already sending, waits up to `max_wait` seconds for its turn.
        """
        lock = self._flush_lock
        if not lock.acquire(timeout=max_wait):
            return
        try:
            with capturing():
                self._flush(logs_only=logs_only)
        except Exception as problem:
            self._debug(f"could not send errors: {problem!r}")
        finally:
            lock.release()

    def flush_within(self, timeout: float) -> None:
        """Like `flush`, but the caller waits at most `timeout` seconds. Sending then carries on."""
        try:
            thread = threading.Thread(
                target=self.flush, args=(timeout,), name="bugbuster-flush", daemon=True
            )
            thread.start()
            thread.join(timeout)
        except Exception as problem:  # Python starts no threads while it is exiting
            self._debug(f"could not send errors: {problem!r}")

    def send_before_exit(self, timeout: float = EXIT_TIMEOUT_SECONDS) -> None:
        """Sends what is left and lets go of the Agent once it has read it, all within `timeout`
        seconds: for a server that has stopped, whose process may end as soon as this returns.
        Reporting carries on, in case it does not."""
        deadline = time.monotonic() + timeout
        self.flush_within(timeout)
        self._transport.close(deadline - time.monotonic())

    def _flush(self, *, logs_only: bool = False) -> None:
        if time.monotonic() < self._paused_until:
            return  # the backend asked for a pause; errors keep being counted meanwhile
        records: list[wire.Record] = []
        # The drops are reported with the errors, every 5 seconds.
        drops: DropCounts | None = None
        if not logs_only:
            groups, drops = self._table.drain()
            records = [
                record for group in groups if (record := self._build_record(group)) is not None
            ]
        lines = self._logs.drain()
        if self._options.log_requests is not None:
            self._take_requests(lines)
            if not logs_only and self._options.log_requests == "group":
                routes, examples = self._routes.drain(time.time())
                service = self._options.service
                records += [wire.build_route_record(route, service) for route in routes]
                for request, kept in examples:
                    self._add_request_line(lines, request, kept)
        # Errors go first: they matter more, and an app that is exiting may not wait for the rest.
        for line in lines:
            # One at a time, so that a strange one (a date in the year 50,000) loses nothing else.
            try:
                sequence = next(self._log_sequence)
                records.append(
                    wire.build_log_record(redact_line(line), sequence, self._options.service)
                )
            except Exception as problem:
                self._debug(f"could not send a log line: {problem!r}")
        pending = list(wire.split_into_batches(records, MAX_BATCH_BYTES))
        if not pending:
            if drops is not None:
                self._table.add_drops(drops)  # report them along with the next error
            return

        # With the first batch only: the backend adds up every one of these it gets.
        unreported_drops = drops
        while pending:
            payload = b"".join(record.data for record in pending[0])
            if unreported_drops is not None:
                payload += wire.encode(wire.drops_item(unreported_drops))
            try:
                directives = self._transport.send(payload, self._stopping)
            except TransportError as problem:
                self._debug(str(problem))
                lost = DropCounts(unsent=sum(r.count for batch in pending for r in batch))
                if unreported_drops is not None:
                    lost.add(unreported_drops)
                self._table.add_drops(lost)
                return
            del pending[0]
            unreported_drops = None
            if directives is not None:
                now = time.monotonic()
                self._sample_rate = directives.error_sample_rate
                self._log_sample_rate = directives.log_sample_rate
                self._paused_until = now + directives.retry_after_seconds
                for fingerprint in directives.suppressed_fingerprints:
                    self._suppressed_until[fingerprint] = now + SUPPRESSION_SECONDS

    def _take_requests(self, lines: list[LogLine]) -> None:
        """The requests that have finished: each one's line, or counted in its route."""
        options = self._options
        waiting = self._requests
        grouped = options.log_requests == "group"
        for _ in range(len(waiting)):  # not those that finish meanwhile, or this might not end
            request = waiting.popleft()
            if not grouped:
                self._add_request_line(lines, request, None)
                continue
            # Every failed and every slow request keeps its line; the rest are only counted, and
            # a few of them become the route's examples.
            failed = request.status >= 500 or request.captured
            logged = failed or request.duration_ms >= options.slow_request_ms
            if logged:
                self._add_request_line(lines, request, "error" if failed else "slow")
            self._routes.record(request, logged)

    def _add_request_line(
        self, lines: list[LogLine], request: RequestContext, kept: str | None
    ) -> None:
        options = self._options
        if not options.request_lines:
            return
        level = status_level(request.status)
        if options.log_level is not None and level < options.log_level:
            return
        if self._log_sample_rate < 1 and random.random() >= self._log_sample_rate:
            self._table.add_drops(DropCounts(sampled_out=1))
            return
        # Redacted here rather than as a whole line, which would cost several times as much.
        path = redact_text(request.path)[: MAX_LOG_MESSAGE_CHARS // 2]
        level, message, fields = request_line(request, path, kept)
        trace = (request.trace_id, request.span_id)
        line = LogLine(request.timestamp, level, None, message, fields, trace=trace, redacted=True)
        lines.append(line)

    def _build_record(self, group: Group) -> wire.Record | None:
        """None if the app's before_send says not to send it."""
        options = self._options
        text = format_example(
            group.example, options.service, options.include_messages, options.before_send
        )
        if text is None:
            return None
        suppressed = time.monotonic() < self._suppressed_until.get(group.fingerprint, 0.0)
        return wire.build_record(
            group, text, options.service, sent_at=time.time(), with_example=not suppressed
        )

    def shutdown(self, timeout: float = EXIT_TIMEOUT_SECONDS) -> None:
        """Stops listening and sends what is left, taking at most about `timeout` seconds."""
        if self._stopping.is_set():
            return
        for uninstall in self._listeners:
            uninstall()
        self._listeners.clear()
        self._stopping.set()
        self._wake.set()  # the background thread sends what is left, and then ends
        deadline = time.monotonic() + timeout
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout)
        self._transport.close(deadline - time.monotonic())

    def _debug(self, message: str) -> None:
        if self._options.debug:
            print(f"bugbuster: {message}", file=sys.stderr)


def _mark_captured(error: BaseException) -> bool:
    """False if this error was just captured: frameworks often log one that the app has logged.

    A mark on the error itself, because most exceptions cannot be put in a WeakSet.
    """
    now = time.monotonic()
    captured_at = getattr(error, _CAPTURED_MARK, None)
    if isinstance(captured_at, float) and now - captured_at < SAME_FAILURE_SECONDS:
        return False
    with contextlib.suppress(Exception):  # one that refuses new attributes may count twice
        setattr(error, _CAPTURED_MARK, now)
    return True


def _type_name(error: BaseException) -> str:
    cls = type(error)
    if cls.__module__ in ("builtins", "__main__"):
        return cls.__qualname__
    return f"{cls.__module__}.{cls.__qualname__}"


def _message_of(error: BaseException) -> str:
    try:
        return str(error)[:MAX_MESSAGE_CHARS]
    except Exception:
        return "<the error's message could not be read>"


def _summarize(error: BaseException) -> TracebackException:
    return TracebackException(
        type(error),
        error,
        error.__traceback__,
        limit=-MAX_FRAMES,  # the frames closest to the error
        lookup_lines=False,  # reads source files, so it is left for the background thread
        capture_locals=False,  # they hold passwords, request bodies and personal data
    )


# -- The public functions. --

_client: Client | None = None


def init(
    *,
    project: str,
    api_key: str | None = None,
    backend_url: str | None = None,
    environment: str | None = None,
    release: str | None = None,
    listen: bool = True,
    capture_log_messages: bool = False,
    capture_logs: bool | str = False,
    ignore_loggers: Iterable[str] = (),
    in_app_include: Iterable[str] = (),
    in_app_exclude: Iterable[str] = (),
    include_messages: bool = True,
    before_send: BeforeSend | None = None,
    log_requests: bool | str = False,
    ignore_paths: Iterable[str] = (),
    slow_request_ms: float = DEFAULT_SLOW_REQUEST_MS,
    cause_header: bool = True,
    agent_socket_path: str = DEFAULT_AGENT_SOCKET,
    debug: bool = False,
) -> bool:
    """Starts reporting this app's errors. Call it once, at startup, after setting up logging.

    Returns whether reporting is on. It is off, and everything else here does nothing, when there
    is no API key: that is how to leave it off on a developer's machine and in tests.

    project: this service's name, as shown in the dashboard.
    api_key, backend_url, environment, release: default to the environment variables
        BUGBUSTER_API_KEY, BUGBUSTER_BACKEND_URL, BUGBUSTER_ENVIRONMENT, BUGBUSTER_RELEASE.
    listen: report errors the app logs or does not catch. False reports only what you capture
        yourself.
    capture_log_messages: also report what the app logs as an error when there is no exception.
    capture_logs: also send what the app logs, to read in the dashboard's Logs page. True sends
        INFO and above; "DEBUG", "INFO", "WARNING" or "ERROR" sends that level and above.
    ignore_loggers: names of loggers to ignore, along with the loggers under them.
    in_app_include: names of modules that are the app's own code, along with the modules under
        them, wherever they are installed. For an app installed with `pip install`.
    in_app_exclude: names of modules that are not the app's own code, such as copied-in libraries.
        Where the two overlap, the longer name wins.
    include_messages: False sends no error messages and no log lines, for apps whose messages may
        contain private data. Error types and tracebacks (without messages) are still sent.
    before_send: called with each error as a dict before it is sent. Return it, changed or not,
        or return None to not send it. Not called for log lines.
    log_requests: for apps with the middleware (bugbuster.ASGIMiddleware, WSGIMiddleware or
        DjangoMiddleware), also send request logs. True sends a line per request:
        "GET /orders/42 200 12.5ms". "group" sends, per route and per 5 seconds, a count, the
        status codes and a latency histogram, with lines only for the requests that failed or
        were slow, and a few examples per route.
    ignore_paths: paths whose requests are left out of request logs, such as "/healthz".
    slow_request_ms: with log_requests="group", requests at least this slow keep their line.
    cause_header: on a 5xx answered to another traced service, name the error in an X-BB-Cause
        response header, so that the caller's errors are linked to it.
    agent_socket_path: where the BugBuster Agent listens, if there is one on this machine.
    debug: print the SDK's own problems, such as a wrong API key, to stderr.
    """
    global _client
    try:
        shutdown()
        set_in_app_modules(
            _module_names(in_app_include, "in_app_include"),
            _module_names(in_app_exclude, "in_app_exclude"),
        )
        key = _setting(api_key, "BUGBUSTER_API_KEY")
        if not key:
            return False

        transport: Transport
        if AgentTransport.is_available(agent_socket_path):
            transport = AgentTransport(agent_socket_path)
        else:
            url = _ingest_url(_setting(backend_url, "BUGBUSTER_BACKEND_URL"))
            transport = HttpTransport(url, key)

        log_level = parse_level(capture_logs)
        if log_level is not None and not include_messages:
            print("bugbuster: not sending logs, because include_messages is off", file=sys.stderr)
            log_level = None
        request_logs = _request_logs(log_requests)
        if request_logs is not None and not include_messages:
            print(
                "bugbuster: not sending request log lines, because include_messages is off",
                file=sys.stderr,
            )
            if request_logs == "line":
                request_logs = None  # nothing would be left to send
        if isinstance(ignore_paths, str):
            ignore_paths = [ignore_paths]
        slow_ms = float(slow_request_ms)
        if not slow_ms >= 0:
            raise ValueError("slow_request_ms must be a number of milliseconds")

        service = wire.Service(
            name=project.strip() or "unnamed",
            release=_setting(release, "BUGBUSTER_RELEASE"),
            environment=_setting(environment, "BUGBUSTER_ENVIRONMENT") or "production",
        )
        options = Options(
            service=service,
            ignore_loggers=tuple(ignore_loggers),
            capture_log_messages=capture_log_messages,
            log_level=log_level,
            include_messages=include_messages,
            before_send=before_send,
            debug=debug,
            log_requests=request_logs,
            request_lines=include_messages,
            ignore_paths=frozenset(str(path) for path in ignore_paths),
            slow_request_ms=slow_ms,
            cause_header=bool(cause_header),
        )
        client = Client(options, transport)
        if listen:
            client.listen()
        _client = client
        call_at_worker_exit(shutdown)
        return True
    except Exception as problem:
        # Shown even without `debug`: someone meant to turn this on and it is not on.
        print(f"bugbuster: not reporting errors: {problem}", file=sys.stderr)
        return False


def capture_exception(error: BaseException | None = None) -> None:
    """Reports an error. Inside an `except` block, the argument can be left out."""
    client = _client
    if client is None:
        return
    error = error if isinstance(error, BaseException) else sys.exc_info()[1]
    if error is not None:
        client.capture_exception(error, caller_frame(sys._getframe()))


def capture_message(message: str) -> None:
    """Reports a problem that is not an exception. Grouped by the line that calls this."""
    client = _client
    if client is not None:
        client.capture_message(str(message), caller_frame(sys._getframe()))


def flush(timeout: float = EXIT_TIMEOUT_SECONDS) -> None:
    """Sends everything captured so far, waiting at most `timeout` seconds for it. For serverless
    functions, which may be paused as soon as they return."""
    client = _client
    if client is not None:
        client.flush_within(timeout)


def shutdown(timeout: float = EXIT_TIMEOUT_SECONDS) -> None:
    """Stops reporting, after sending what is left. Happens by itself when the app exits."""
    global _client
    client, _client = _client, None
    if client is not None:
        client.shutdown(timeout)


def _setting(value: str | None, variable: str) -> str | None:
    """An argument, or else an environment variable. Blank counts as not set."""
    text = (value if value is not None else os.environ.get(variable, "")).strip()
    return text or None


def _request_logs(log_requests: bool | str) -> str | None:
    if log_requests is False:
        return None
    if log_requests is True:
        return "line"
    if log_requests == "group":
        return "group"
    raise ValueError('log_requests must be True, False or "group"')


def _module_names(names: Iterable[str], option: str) -> tuple[str, ...]:
    if isinstance(names, str):  # in_app_include="orders" would otherwise be o, r, d, e, r, s
        names = [names]
    checked = tuple(str(name).strip() for name in names)
    for name in checked:
        if not all(part.isidentifier() for part in name.split(".")):
            raise ValueError(f'{option} takes module names, such as "orders", not {name!r}')
    return checked


def _ingest_url(backend_url: str | None) -> str:
    if backend_url is None:
        raise ValueError("no backend URL: set BUGBUSTER_BACKEND_URL")
    parts = urlsplit(backend_url)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise ValueError("the backend URL must start with https:// or http://")
    # The dashboard takes the URL without /ingest, so people paste either one.
    return backend_url.rstrip("/") + "/ingest" if parts.path in ("", "/") else backend_url


def _at_server_stop() -> None:
    client = _client
    if client is not None:
        client.send_before_exit()


def _after_fork() -> None:
    if _client is not None:
        _client.after_fork()
        call_at_worker_exit(shutdown)


atexit.register(shutdown)
if hasattr(os, "register_at_fork"):  # there is no fork on Windows
    os.register_at_fork(after_in_child=_after_fork)
