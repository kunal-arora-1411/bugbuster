"""The example service in Python: the same small orders API as ../service.mjs, doing the same work
per request and failing the same share of them. run.mjs runs it without telemetry, with BugBuster
(direct or through a local Agent), with Sentry and with OpenTelemetry, so the only difference
between the runs is the telemetry.

    python service.py <mode> <collectorUrl> <agentSocket> <failEvery> <kinds>

mode:      none | otel | sentry | sentry-tracing | bugbuster | bugbuster-agent, each BugBuster
           mode optionally with "-logs" (`capture_logs=True`, so the access-log line the app writes
           for every request is sent): bugbuster-logs, bugbuster-agent-logs
failEvery: 0 = no request fails, 10 = every 10th fails, 1 = every request fails
kinds:     how many different errors the failures are spread over

The server is the standard library's threaded HTTP server, a thread per connection, so nothing but
the telemetry differs between runs. Every mode writes the same access-log line per request through
`logging`, at INFO, to a handler that discards it: the app's own logging is in the baseline, and
`-logs` measures only what sending it costs.

Prints {"port": n} once listening. Control routes (not counted as load):
  /__reset     start measuring
  /__shutdown  the SDK's shutdown (its final flush), timed; replies with everything measured since
               /__reset, final flush included, then exits
"""

from __future__ import annotations

import gc
import json
import logging
import os
import platform
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

DEFAULTS = ["none", "", "", "0", "1"]
mode, collector_url, agent_socket, fail_every_arg, kinds_arg = (
    sys.argv[1:] + DEFAULTS[len(sys.argv) - 1 :]
)[:5]
fail_every = int(fail_every_arg)
kinds = max(1, int(kinds_arg))

logging.getLogger().setLevel(logging.INFO)
logging.getLogger().addHandler(logging.NullHandler())
access_log = logging.getLogger("orders.access")

bb: Any = None
otel: Any = None
sentry: Any = None

if mode.startswith("bugbuster"):
    import bugbuster

    on = bugbuster.init(
        project="orders-api",
        api_key="sk_bench",
        environment="bench",
        backend_url=f"{collector_url}/ingest",
        # Never an Agent that happens to run on this machine, unless asked for.
        agent_socket_path=agent_socket if "agent" in mode else "/nonexistent/bugbuster.sock",
        capture_logs="-logs" in mode,
    )
    if not on:
        sys.exit("BugBuster did not start")
    bb = bugbuster
elif mode in ("otel", "sentry", "sentry-tracing"):
    pass  # set up below, once the functions it needs exist
elif mode != "none":
    sys.exit(f"unknown mode {mode}")


class OpenTelemetry:
    """OpenTelemetry as a service usually runs it: a server span for every request, made current
    for the request (as the WSGI and ASGI instrumentations do), the error recorded on it with
    record_exception and status ERROR, and spans exported in batches over OTLP/protobuf by the
    BatchSpanProcessor, every setting at its default. Written out by hand to match what the
    instrumentations do per request, without their other features, as the Node service does."""

    def __init__(self) -> None:
        from opentelemetry import context, trace
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import BatchSpanProcessor, SpanExportResult
        from opentelemetry.trace import SpanKind, Status, StatusCode

        self._context, self._trace = context, trace
        self._kind, self._status, self._code = SpanKind, Status, StatusCode
        self._lock = threading.Lock()
        self.counts = {"ended": 0, "exported": 0, "errorsExported": 0}
        counts, lock = self.counts, self._lock

        class CountingExporter(OTLPSpanExporter):
            """Counts what the exporter manages to send, so drops are measured, not assumed."""

            def export(self, spans):  # type: ignore[no-untyped-def]
                result = super().export(spans)
                if result is SpanExportResult.SUCCESS:
                    errors = sum(1 for s in spans if s.status.status_code is StatusCode.ERROR)
                    with lock:
                        counts["exported"] += len(spans)
                        counts["errorsExported"] += errors
                return result

        self._provider = TracerProvider()
        self._provider.add_span_processor(
            BatchSpanProcessor(CountingExporter(endpoint=f"{collector_url}/v1/traces"))
        )
        self._tracer = self._provider.get_tracer("orders-api", "1.0.0")

    def handle(self, request: Handler) -> None:
        span = self._tracer.start_span(
            "GET /orders/:id",
            kind=self._kind.SERVER,
            attributes={
                "http.request.method": request.command,
                "url.path": request.path,
                "url.scheme": "http",
                "http.route": "/orders/:id",
                "server.address": "127.0.0.1",
                "network.peer.address": request.client_address[0],
                "user_agent.original": request.headers.get("user-agent", ""),
            },
        )
        token = self._context.attach(self._trace.set_span_in_context(span))
        try:
            status = handle_order(request)
        finally:
            self._context.detach(token)
        span.set_attribute("http.response.status_code", status)
        span.end()
        with self._lock:
            self.counts["ended"] += 1

    def record_error(self, error: Exception) -> None:
        span = self._trace.get_current_span()
        span.record_exception(error)
        span.set_status(self._status(self._code.ERROR, str(error)))

    def shutdown(self) -> None:
        self._provider.force_flush()
        self._provider.shutdown()


class Sentry:
    """Sentry as its WSGI integration (and so Flask's and Django's) runs it for every request: an
    isolation scope with the request's details, a session counted for the request, the incoming
    trace continued and a server span started, which with tracing on (`traces_sample_rate=1.0`)
    is sent (sentry-sdk 3 sends it as a `span` item, where 2.x sent a transaction). The error is
    reported with capture_exception, as the integration's error handler does. Every other setting
    is Sentry's default: the transport's queue holds 100 envelopes, and what does not fit is
    dropped and counted in a client report.

    Written out by hand, as the integration does it, because the service is not a WSGI app (the
    OpenTelemetry mode does the same). "sentry" leaves tracing off, as Sentry does by default:
    errors only, the counterpart of BugBuster's rows. "sentry-tracing" is the counterpart of
    OpenTelemetry's span per request."""

    def __init__(self, tracing: bool) -> None:
        import sentry_sdk
        from sentry_sdk.sessions import track_session

        self._sdk, self._track_session = sentry_sdk, track_session
        sentry_sdk.init(
            dsn=collector_url.replace("://", "://public@", 1) + "/1",
            environment="bench",
            release="orders-api@1.0.0",
            traces_sample_rate=1.0 if tracing else None,
        )

    def handle(self, request: Handler) -> None:
        sdk = self._sdk
        with sdk.isolation_scope() as scope, self._track_session(scope, session_mode="request"):
            scope.clear_breadcrumbs()
            scope.add_event_processor(self._request_details(request))
            sdk.continue_trace(dict(request.headers))
            with sdk.start_span(
                name="GET /orders/:id",
                attributes={
                    "sentry.op": "http.server",
                    "sentry.origin": "manual",
                    "sentry.segment.name.source": "route",
                    "http.request.method": request.command,
                    "url.path": request.path,
                    "url.scheme": "http",
                    "server.address": "127.0.0.1",
                    "user_agent.original": request.headers.get("user-agent", ""),
                },
                parent_span=None,
            ) as span:
                status = handle_order(request)
                span.status = "error" if status >= 400 else "ok"
                span.set_attribute("http.response.status_code", status)

    @staticmethod
    def _request_details(request: Handler) -> Any:
        """What the WSGI integration's event processor adds to an event: the request."""
        details = {
            "url": f"http://127.0.0.1{request.path}",
            "method": request.command,
            "headers": dict(request.headers),
            "env": {"REMOTE_ADDR": request.client_address[0]},
        }

        def processor(event: dict[str, Any], hint: Any) -> dict[str, Any]:
            event.setdefault("request", {}).update(details)
            return event

        return processor

    def record_error(self, error: Exception) -> None:
        self._sdk.capture_exception(error)

    def shutdown(self) -> None:
        # As at exit: sends what is queued, then the session counts and the client report. Flushed
        # once first because the report of what was dropped is itself a job on the transport's
        # queue, and is dropped too, unreported, when the queue is still full (in an outage).
        self._sdk.flush(60)
        self._sdk.get_client().close(timeout=60)


# --- The app's own work: what every mode pays. ------------------------------------------------


def price_order(n: int) -> dict[str, Any]:
    items = [
        {"sku": f"sku_{(n * 7 + i) % 997}", "qty": 1 + (n + i) % 3, "price": 4.99 + i}
        for i in range(12)
    ]
    total = sum(item["qty"] * item["price"] for item in items)
    return {"id": f"o_{100000 + n}", "items": items, "total": round(total * 100) / 100}


# The error's type is what makes two failures different issues.
ERROR_KINDS = [
    type("PaymentTimeoutError" if kinds == 1 else f"PaymentError{kind}", (Exception,), {})
    for kind in range(kinds)
]


def charge_card(order: dict[str, Any], n: int) -> None:
    """One throw site."""
    raise ERROR_KINDS[n % kinds](f"card processor timed out for {order['id']}")


served = 0
served_lock = threading.Lock()


def handle_order(request: Handler) -> int:
    global served
    with served_lock:
        served += 1
        n = served
    order = price_order(n)
    try:
        if fail_every > 0 and n % fail_every == 0:
            charge_card(order, n)
        status, body = 200, order
    except Exception as error:
        # What an app's error handler does: report it, then answer 500.
        if bb is not None:
            bb.capture_exception(error)
        if otel is not None:
            otel.record_error(error)
        if sentry is not None:
            sentry.record_error(error)
        status, body = 500, {"error": str(error)}
    request.reply(status, body)
    access_log.info('"%s %s" %d', request.command, request.path, status)
    return status


# --- Measuring. --------------------------------------------------------------------------------

measure = threading.Lock()
probing = False
delays: list[float] = []
peak_rss = 0
cpu_at_zero = 0.0
PAGE = os.sysconf("SC_PAGE_SIZE") if hasattr(os, "sysconf") else 4096


def rss() -> int:
    """Resident memory now, in bytes (Linux); elsewhere the peak so far."""
    try:
        with open("/proc/self/statm") as statm:
            return int(statm.read().split()[1]) * PAGE
    except OSError:
        try:
            import resource

            return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024
        except ImportError:
            return 0


def probe() -> None:
    """The Python counterpart of Node's event-loop delay monitor: a thread that asks to sleep 1 ms
    and records how much later than that it woke. Work that holds the global interpreter lock,
    such as an SDK's background thread, shows up as delay. Also samples memory every 20 ms."""
    global peak_rss
    tick = 0
    while True:
        started = time.perf_counter()
        time.sleep(0.001)
        late = max(0.0, time.perf_counter() - started - 0.001)
        with measure:
            if probing:
                delays.append(late)
            if tick % 20 == 0:
                peak_rss = max(peak_rss, rss())
        tick += 1


def control(request: Handler) -> None:
    global probing, peak_rss, cpu_at_zero
    if request.path == "/__reset":
        gc.collect()
        with measure:
            cpu_at_zero = time.process_time()
            delays.clear()
            probing = True
            peak_rss = rss()
        request.reply(200, {"ok": True})
        return
    if request.path == "/__shutdown":
        started = time.perf_counter()
        if bb is not None:
            bb.shutdown(60)
        if otel is not None:
            otel.shutdown()
        if sentry is not None:
            sentry.shutdown()
        # Measured after the final flush: work an SDK leaves for the end is still its work.
        final_flush = time.perf_counter() - started
        with measure:
            cpu = time.process_time() - cpu_at_zero
            probing = False
            ordered = sorted(delays)
            peak = max(peak_rss, rss())
        p99 = ordered[min(len(ordered) - 1, len(ordered) * 99 // 100)] if ordered else 0.0
        request.reply(
            200,
            {
                "finalFlushMs": final_flush * 1000,
                "otel": otel.counts if otel is not None else None,
                "cpuMs": cpu * 1000,
                "loopP99Ms": p99 * 1000,
                "loopMaxMs": (ordered[-1] if ordered else 0.0) * 1000,
                "peakRssMb": peak / 2**20,
                "runtime": f"Python {platform.python_version()}",
            },
        )
        threading.Timer(0.05, lambda: os._exit(0)).start()
        return
    request.reply(404, {})


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"  # keep-alive, as the load generator expects
    disable_nagle_algorithm = True  # headers and body are two writes

    def do_GET(self) -> None:  # noqa: N802 (the standard library's name)
        if self.path.startswith("/__"):
            control(self)
        elif otel is not None:
            otel.handle(self)
        elif sentry is not None:
            sentry.handle(self)
        else:
            handle_order(self)

    def reply(self, status: int, body: Any) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        pass  # the access line is the app's own, written in handle_order


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128  # the load opens all its connections at once


if mode == "otel":
    otel = OpenTelemetry()
elif mode.startswith("sentry"):
    sentry = Sentry(tracing=mode == "sentry-tracing")

threading.Thread(target=probe, daemon=True).start()
# BENCH_HOST=0.0.0.0 when the load comes from another container (bench/docker).
server = Server((os.environ.get("BENCH_HOST", "127.0.0.1"), 0), Handler)
print(json.dumps({"port": server.server_address[1]}), flush=True)
server.serve_forever()
