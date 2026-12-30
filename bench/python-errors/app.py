"""The app being measured. A new process every run:
python app.py SDK SCENARIO EVENTS RATE URL [AGENT_SOCKET]"""

from __future__ import annotations

import json
import resource
import sys
import time
from array import array

import sdks
from workload import ROUTES, handle_request, kind_of

# The first errors load modules and read source files, once per process.
WARM_UP = 20


def main() -> None:
    sdk_name, scenario, events_arg, rate_arg, collector, *agent = sys.argv[1:]
    events, rate = int(events_arg), float(rate_arg)
    kinds = [kind_of(scenario, i) for i in range(events)]
    sdk = sdks.start(sdk_name, collector, agent[0] if agent else None)

    report, clock = sdk.report, time.perf_counter_ns
    latencies = array("Q", bytes(8 * events))
    cpu_before, began = time.process_time(), time.perf_counter()
    for i in range(events):
        wait = began + i / rate - time.perf_counter()
        if wait > 0:
            time.sleep(wait)
        kind = kinds[i]
        try:
            handle_request(i, kind)
        except Exception as error:
            started = clock()
            report(error, ROUTES[kind % len(ROUTES)])
            latencies[i] = clock() - started
    storm_seconds = time.perf_counter() - began

    flush_began = time.perf_counter()
    sdk.flush()
    flush_seconds = time.perf_counter() - flush_began
    cpu_seconds = time.process_time() - cpu_before

    ordered = sorted(latencies[WARM_UP:])

    def percentile(p: float) -> float:
        return ordered[min(len(ordered) - 1, int(len(ordered) * p / 100))] / 1000

    print(
        "RESULT "
        + json.dumps(
            {
                "p50_us": percentile(50),
                "p95_us": percentile(95),
                "p99_us": percentile(99),
                "max_us": ordered[-1] / 1000,
                "mean_us": sum(ordered) / len(ordered) / 1000,
                "cpu_ms": cpu_seconds * 1000,
                "storm_s": storm_seconds,
                "flush_s": flush_seconds,
                "peak_rss_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024,
            }
        )
    )


if __name__ == "__main__":
    main()
