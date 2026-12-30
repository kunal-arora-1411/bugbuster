"""Runs the whole benchmark:
python run.py [--runs 5] [--parts steady,storm,incident,many-kinds,web] [--note TEXT]"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import platform
import re
import signal
import socket
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.request
from collections.abc import Iterator
from importlib.metadata import version
from pathlib import Path
from typing import Any

from sdks import LABELS

COLLECTOR_PORT, WEB_PORT = 9400, 9500
COLLECTOR, WEB = f"http://127.0.0.1:{COLLECTOR_PORT}", f"http://127.0.0.1:{WEB_PORT}"


def cores(variable: str, default: str) -> set[int]:
    """A set of CPU cores, as in BENCH_APP_CORES=1 or BENCH_COLLECTOR_CORES=6-9."""
    found: set[int] = set()
    for part in os.environ.get(variable, default).split(","):
        first, _, last = part.partition("-")
        found.update(range(int(first), int(last or first) + 1))
    return found


# The app, the collector and the load generator each get their own cores. The Agent runs on the
# collector's: like the backend, it is not the app, and its CPU is not counted as the app's.
APP_CORES = cores("BENCH_APP_CORES", "2-3")
COLLECTOR_CORES = cores("BENCH_COLLECTOR_CORES", "6-9")
LOAD_CORES = cores("BENCH_LOAD_CORES", "12-13")

SDKS = ["bugbuster", "bugbuster-agent", "sentry", "sentry-lean", "otel"]
# name -> (errors, errors per second, milliseconds to the backend, what it shows)
PARTS: dict[str, tuple[int, float, int, str]] = {
    "steady": (1000, 100, 50, "10 kinds of error, one dominant: an app with a few errors"),
    "storm": (50_000, 10_000, 0, "one error, repeated: a database timeout"),
    "incident": (50_000, 10_000, 0, "10 kinds of error, one dominant (Zipf-weighted)"),
    "many-kinds": (50_000, 10_000, 0, "5,000 kinds of error, evenly spread"),
    "all-new": (50_000, 10_000, 0, "every error a new kind: nothing repeats"),
    "new-under-cap": (1_000, 1_000, 0, "every error a new kind, few enough to keep all of them"),
}
# Printed under these parts' tables: "arrived" means counted, and BugBuster's buffer fills up.
_CAP_NOTE = (
    "BugBuster kept about 1,350 of {} apart. Its buffer holds 8 MB between two sends, 5 seconds "
    "apart; once it is full, errors of a kind not in it yet are counted together in one overflow "
    "issue. All 50,000 are counted, but most were only counted, which is much cheaper than "
    "recording a new error. See `new-under-cap` for that cost."
)
PART_NOTES = {
    "many-kinds": _CAP_NOTE.format("the 5,000 kinds"),
    "all-new": _CAP_NOTE.format("these errors"),
}
# Printed under the web table: the healthy page measures per-request work, not error reporting.
WEB_NOTE = (
    "The healthy-request columns measure the work each SDK does on every request, not error "
    "reporting. Sentry's FastAPI integration wraps every request, and OpenTelemetry's FastAPI "
    "instrumentation records a span for each one. bugbuster-sdk 0.2.0 does not look at requests, "
    "which is why it matches the baseline; the request middleware added since is not measured "
    "here."
)

# Pages of web.py, and how many requests a second to measure their speed at.
WEB_PAGES, WEB_RATE, WEB_SECONDS = {"boom": "/boom/0", "ok": "/ok"}, 50, 10
SECONDS_TO_SEND = 8

Run = dict[str, float]


def pinned(cores: set[int]) -> Any:
    return lambda: os.sched_setaffinity(0, cores)


def ask(path: str) -> Any:
    with urllib.request.urlopen(COLLECTOR + path, timeout=600) as answer:
        return json.loads(answer.read())


def wait_until_up(url: str) -> None:
    for _ in range(200):
        try:
            urllib.request.urlopen(url, timeout=1).close()
            return
        except OSError:
            time.sleep(0.1)
    raise RuntimeError(f"{url} did not start")


@contextlib.contextmanager
def agent_for(sdk: str) -> Iterator[str | None]:
    """For the "via Agent" rows, a real Agent for the app to write to; its socket. When the
    block ends, the Agent sends what it still holds and stops, before anything is counted."""
    if sdk != "bugbuster-agent":
        yield None
        return
    with tempfile.TemporaryDirectory() as folder:
        socket_path = f"{folder}/agent.sock"
        agent = subprocess.Popen(
            ["node", "agent.mjs", socket_path, f"{COLLECTOR}/ingest"],
            stdout=subprocess.PIPE,
            text=True,
            preexec_fn=pinned(COLLECTOR_CORES),
        )
        try:
            assert agent.stdout is not None and agent.stdout.readline().strip() == "ready"
            yield socket_path
        finally:
            agent.send_signal(signal.SIGTERM)
            try:
                agent.wait(60)
            except subprocess.TimeoutExpired:
                agent.kill()
                agent.wait()


def run_app(sdk: str, scenario: str, events: int, rate: float, delay_ms: int) -> Run:
    ask(f"/start?delay_ms={delay_ms}")
    command = [sys.executable, "app.py", sdk, scenario, str(events), str(rate), COLLECTOR]
    with agent_for(sdk) as socket_path:
        done = subprocess.run(
            command + ([socket_path] if socket_path else []),
            capture_output=True,
            text=True,
            preexec_fn=pinned(APP_CORES),
            timeout=1200,
        )
    lines = [line for line in done.stdout.splitlines() if line.startswith("RESULT ")]
    if done.returncode or not lines:
        raise RuntimeError(f"{sdk}/{scenario} failed: {done.stderr[-2000:]}")
    return {**json.loads(lines[0].removeprefix("RESULT ")), **ask("/take")}


def most_requests_per_second(path: str, seconds: int) -> tuple[float, float]:
    """Requests per second with 16 connections always busy, and how many requests that was."""
    output = subprocess.run(
        ["wrk", "-t1", "-c16", f"-d{seconds}s", WEB + path],
        capture_output=True,
        text=True,
        preexec_fn=pinned(LOAD_CORES),
        check=True,
    ).stdout
    rate = re.search(r"Requests/sec:\s+([\d.]+)", output)
    total = re.search(r"(\d+) requests in", output)
    assert rate and total, output
    return float(rate[1]), float(total[1])


def request_times(path: str) -> list[float]:
    """Milliseconds each request took, at a steady rate. A new connection each time, because
    uvicorn closes the connection after an error."""
    times = []
    began = time.perf_counter()
    for i in range(WEB_RATE * WEB_SECONDS):
        wait = began + i / WEB_RATE - time.perf_counter()
        if wait > 0:
            time.sleep(wait)
        started = time.perf_counter()
        with socket.create_connection(("127.0.0.1", WEB_PORT), timeout=30) as connection:
            request = f"GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
            connection.sendall(request.encode())
            while connection.recv(65536):
                pass
        times.append((time.perf_counter() - started) * 1000)
    return times


def run_web(sdk: str) -> Run:
    """Every page gets a new server, so that sending one page's errors does not slow the next."""
    result: Run = {}
    for page, path in WEB_PAGES.items():
        ask("/start?delay_ms=50")
        with agent_for(sdk) as socket_path:
            serve(sdk, page, path, socket_path, result)
        result[f"{page}_delivered"] = ask("/take")["delivered"]
    return result


def serve(sdk: str, page: str, path: str, socket_path: str | None, result: Run) -> None:
    """One uvicorn server with the SDK in it, measured on one page."""
    server = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "web:app",
            "--no-access-log",
            "--port",
            str(WEB_PORT),
        ],
        env={**os.environ, "SDK": sdk, "COLLECTOR": COLLECTOR, "AGENT_SOCKET": socket_path or ""},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        preexec_fn=pinned(APP_CORES),
    )
    try:
        wait_until_up(WEB + "/ok")
        times = sorted(request_times(path)[10:])
        result[f"{page}_p50"] = times[len(times) // 2]
        result[f"{page}_p99"] = times[int(len(times) * 0.99)]
        rate, total = most_requests_per_second(path, 8)
        result[f"{page}_rate"] = rate
        result[f"{page}_total"] = total + WEB_RATE * WEB_SECONDS
        # Every SDK here sends in the background, and loses errors it has not sent yet when
        # uvicorn stops. That is worth knowing, but it is not what this measures.
        time.sleep(SECONDS_TO_SEND)
    finally:
        server.terminate()
        try:
            server.wait(30)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait()


def median(runs: list[Run], key: str) -> float:
    return statistics.median(run[key] for run in runs)


def size(count: float) -> str:
    if count >= 1024 * 1024:
        return f"{count / 1024 / 1024:.1f} MB"
    return f"{count / 1024:.1f} KB" if count >= 1024 else f"{count:.0f} B"


def time_of(microseconds: float) -> str:
    if microseconds >= 1_000_000:
        return f"{microseconds / 1_000_000:.1f} s"
    if microseconds >= 1000:
        return f"{microseconds / 1000:.1f} ms"
    return f"{microseconds:.0f} µs"


def app_table(part: str, results: dict[str, list[Run]]) -> str:
    events = PARTS[part][0]
    base = results["none"]
    lines = [
        "| SDK | Time per error: p50 | p99 | max | App CPU added, per error | Final flush "
        "| Whole storm took | Errors that arrived | Requests | Backend writes | Sent "
        "| Sent, gzipped | Peak memory added |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for sdk, runs in results.items():
        if sdk == "none":
            continue

        def m(key: str, runs: list[Run] = runs) -> float:
            return median(runs, key)

        cpu = (m("cpu_ms") - median(base, "cpu_ms")) * 1000 / events
        arrived = f"{m('delivered'):,.0f}"
        missing = events - m("delivered")
        if missing > 0:
            arrived += f" (**{missing:,.0f} lost**, {m('lost'):,.0f} reported)"
        memory = m("peak_rss_mb") - median(base, "peak_rss_mb")
        lines.append(
            f"| {LABELS[sdk]} | **{time_of(m('p50_us'))}** | {time_of(m('p99_us'))} "
            f"| {time_of(m('max_us'))} | {time_of(cpu)} | {time_of(m('flush_s') * 1e6)} "
            f"| {m('storm_s') + m('flush_s'):.1f} s | {arrived} | {m('requests'):,.0f} "
            f"| {m('writes'):,.0f} | {size(m('wire_bytes'))} "
            f"| {size(m('gzip_bytes'))} | {memory:.0f} MB |"
        )
    return "\n".join(lines)


def web_table(results: dict[str, list[Run]]) -> str:
    lines = [
        "| SDK | Failing request: p50 | p99 | Most failing requests a second | Errors that arrived "
        "| Healthy request: p50 | p99 | Most healthy requests a second |",
        "|---|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for sdk, runs in results.items():
        cells = []
        for page in WEB_PAGES:
            cells += [f"{median(runs, f'{page}_{p}'):.2f} ms" for p in ("p50", "p99")]
            cells.append(f"{median(runs, f'{page}_rate'):,.0f}")
            if page == "boom":
                share = statistics.median(r["boom_delivered"] / r["boom_total"] for r in runs)
                cells.append("—" if sdk == "none" else f"{share:.0%}")
        lines.append(f"| {LABELS[sdk]} | " + " | ".join(cells) + " |")
    return "\n".join(lines)


def report(results: dict[str, dict[str, list[Run]]], runs: int, note: str) -> str:
    cpu = re.search(r"model name\s*:\s*(.+)", Path("/proc/cpuinfo").read_text())
    packages = ("bugbuster-sdk", "sentry-sdk", "opentelemetry-sdk")
    out = [
        "# Python error benchmark: results",
        "",
        f"Made by `run.py` on {time.strftime('%Y-%m-%d')}. Medians of {runs} runs, each in a new "
        "process, with the SDKs taking turns. What this measures: [README.md](README.md).",
        "",
        f"**Machine:** {cpu[1] if cpu else '?'}, {platform.system()} {platform.release()}, "
        f"{os.cpu_count()} cores, Python {platform.python_version()}. **SDKs:** "
        + ", ".join(f"{name} {version(name)}" for name in packages)
        + ", and the BugBuster Agent built from this repo.",
        "",
        f"**Cores:** the app on {sorted(APP_CORES)}, the collector and the Agent on "
        f"{sorted(COLLECTOR_CORES)}, the load generator on {sorted(LOAD_CORES)}."
        + (f" {note}" if note else ""),
    ]
    for part, result in results.items():
        if part == "web":
            out += ["", "## web: a FastAPI app, with one uvicorn worker", ""]
            out += [f"p50 and p99 at {WEB_RATE} requests a second. Backend 50 ms away."]
            out += ["", web_table(result), "", WEB_NOTE]
            continue
        events, rate, delay, what = PARTS[part]
        out += ["", f"## {part}: {events:,} errors, aiming for {rate:,.0f} a second"]
        out += ["", f"{what[0].upper()}{what[1:]}. Backend {delay} ms away."]
        out += ["", app_table(part, result)]
        if part in PART_NOTES:
            out += ["", PART_NOTES[part]]
    return "\n".join(out) + "\n"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--parts", default="steady,storm,incident,many-kinds,web")
    parser.add_argument("--sdks", default=",".join(SDKS))
    parser.add_argument("--out", default="/out")
    parser.add_argument("--note", default="", help="added to the results, about the machine")
    options = parser.parse_args()

    os.sched_setaffinity(0, LOAD_CORES)
    collector = subprocess.Popen(
        [sys.executable, "collector.py", str(COLLECTOR_PORT)], preexec_fn=pinned(COLLECTOR_CORES)
    )
    results: dict[str, dict[str, list[Run]]] = {}
    try:
        wait_until_up(COLLECTOR + "/take")
        for part in options.parts.split(","):
            names = ["none", *options.sdks.split(",")]
            results[part] = {name: [] for name in names}
            for number in range(options.runs):
                for name in names:  # taking turns, so a slow patch does not land on one SDK
                    run = run_web(name) if part == "web" else run_app(name, part, *PARTS[part][:3])
                    results[part][name].append(run)
                    print(part, number + 1, name, json.dumps(run), file=sys.stderr, flush=True)
            folder = Path(options.out)
            folder.mkdir(exist_ok=True)
            (folder / "results.json").write_text(json.dumps(results, indent=1), newline="\n")
            markdown = report(results, options.runs, options.note)
            (folder / "results.md").write_text(markdown, newline="\n")
    finally:
        collector.kill()
    print(report(results, options.runs, options.note))


if __name__ == "__main__":
    main()
