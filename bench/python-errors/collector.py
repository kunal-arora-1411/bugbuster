"""Stands in for all three backends. Keeps what it is sent and decodes it only when asked, so
that decoding never competes with the app being measured."""

from __future__ import annotations

import gzip
import json
import sys
import threading
import time
import zlib
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

received: list[tuple[str, str, bytes]] = []
lock = threading.Lock()
delay_seconds = 0.0


def decompress(encoding: str, body: bytes) -> bytes:
    if encoding == "gzip":
        return gzip.decompress(body)
    if encoding == "deflate":
        return zlib.decompress(body)
    if encoding == "zstd":  # the Agent compresses
        import zstandard

        return zstandard.ZstdDecompressor().decompressobj().decompress(body)
    assert not encoding, f"unexpected encoding {encoding}"
    return body


# A BugBuster backend keeps at most this many example events of one issue (packages/types).
EXAMPLES_KEPT = 6


def count_bugbuster(raw: bytes, examples: Counter[str]) -> tuple[int, int, int]:
    """Errors delivered, errors lost, and what a backend would write: one upsert per count
    record, plus the example events it keeps."""
    delivered = lost = writes = 0
    for line in raw.splitlines():
        item = json.loads(line)
        if item["type"] == "fold":
            delivered += item["payload"]["count"]
            writes += 1
        elif item["type"] == "exemplar":
            fingerprint = item["payload"]["fingerprint"]
            if examples[fingerprint] < EXAMPLES_KEPT:
                examples[fingerprint] += 1
                writes += 1
        elif item["type"] == "meta":
            lost += item["payload"]["droppedQuota"] + item["payload"]["sampledOut"]
    return delivered, lost, writes


def count_sentry(raw: bytes) -> tuple[int, int]:
    delivered = lost = 0
    position = raw.index(b"\n") + 1  # the envelope's own header
    while position < len(raw):
        end = raw.find(b"\n", position)
        line = raw[position:] if end < 0 else raw[position:end]
        if not line.strip():
            break
        header = json.loads(line)
        body_start = end + 1
        payload = raw[body_start : body_start + header["length"]]
        position = body_start + header["length"] + 1
        if header["type"] == "event":
            delivered += 1
        elif header["type"] == "client_report":
            lost += sum(
                entry["quantity"]
                for entry in json.loads(payload)["discarded_events"]
                if entry["category"] == "error"
            )
    return delivered, lost


def count_otel(raw: bytes) -> tuple[int, int]:
    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

    message = ExportTraceServiceRequest.FromString(raw)
    spans = [s for r in message.resource_spans for scope in r.scope_spans for s in scope.spans]
    return sum(1 for s in spans if any(e.name == "exception" for e in s.events)), 0


def summarize() -> dict[str, int]:
    with lock:
        batch = list(received)
        received.clear()
    stats = {"requests": len(batch), "wire_bytes": 0, "gzip_bytes": 0, "delivered": 0, "lost": 0}
    stats["writes"] = 0
    examples: Counter[str] = Counter()
    for path, encoding, body in batch:
        raw = decompress(encoding, body)
        stats["wire_bytes"] += len(body)
        stats["gzip_bytes"] += len(gzip.compress(raw, 6))
        if path.startswith("/ingest"):
            delivered, lost, writes = count_bugbuster(raw, examples)
        else:
            # Sentry and OpenTelemetry: one record for every error they deliver.
            delivered, lost = (count_sentry if "/envelope" in path else count_otel)(raw)
            writes = delivered
        stats["delivered"] += delivered
        stats["lost"] += lost
        stats["writes"] += writes
    return stats


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    disable_nagle_algorithm = True

    def do_POST(self) -> None:
        if "chunked" in self.headers.get("Transfer-Encoding", ""):
            raise NotImplementedError("chunked request")
        body = self.rfile.read(int(self.headers["Content-Length"]))
        time.sleep(delay_seconds)  # the distance to a real backend
        with lock:
            received.append((self.path, self.headers.get("Content-Encoding", ""), body))
        self.answer(b"{}" if "/v1/traces" not in self.path else b"")

    def do_GET(self) -> None:
        global delay_seconds
        url = urlsplit(self.path)
        if url.path == "/start":
            delay_seconds = float(parse_qs(url.query)["delay_ms"][0]) / 1000
            with lock:
                received.clear()
            self.answer(b"{}")
        else:
            self.answer(json.dumps(summarize()).encode())

    def answer(self, body: bytes) -> None:
        # bugbuster 202s, the others 200: every SDK takes any 2xx as a success
        self.send_response(202 if self.path.startswith("/ingest") else 200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: object) -> None:
        pass


class Server(ThreadingHTTPServer):
    request_queue_size = 256
    daemon_threads = True


if __name__ == "__main__":
    Server(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
