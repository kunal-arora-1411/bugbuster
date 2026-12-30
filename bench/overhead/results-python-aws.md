# Overhead (Python): the same service without telemetry, with BugBuster and with OpenTelemetry and Sentry

20,000 requests per run (after 2,000 warm-up requests, whose errors, spans and records are counted too), 32 at a time, 5 rounds, each setup in a fresh process every round.

**Machine:** AMD EPYC 7713 64-Core Processor, 4 cores · linux · the service on Python 3.11.2 · Docker, cores pinned: app 1, Agent 2, backend 2, load 3

*Scheduling delay* is how late a thread (Python) or goroutine (Go) that sleeps 1 ms wakes up: what Node's event-loop delay measures, for a service that runs requests in threads.

### clean: no request fails

App CPU added per request: the median of 5 rounds, each against that round's no-telemetry run, with a 95% confidence interval.

| | App CPU added per request [95% CI] | Agent CPU per request |
|---|---:|---:|
| BugBuster, direct | −2.4 µs [−26.1, +13.6] | — |
| BugBuster, via Agent | −0.5 µs [−22.7, +30.9] | 0.1 µs |
| BugBuster + log lines, direct | +83.9 µs [+64.4, +96.5] | — |
| BugBuster + log lines, via Agent | +74.6 µs [+51.4, +104.6] | 25.8 µs |
| OpenTelemetry (OTLP/protobuf) | +148.2 µs [+134.0, +183.5] | — |
| Sentry (errors only) | +99.3 µs [+77.1, +111.8] | — |
| Sentry + tracing (a transaction per request) | +317.3 µs [+289.3, +345.1] | — |

| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Scheduling delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Log lines delivered |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| No telemetry | 3,489 ms | 5,732 | 5.0 ms / 17.3 ms | 170.5 µs | 5.5 ms / 26.4 ms | — | 22 MB | — | — | — | — | — |
| BugBuster, direct | 3,450 ms (-1.1%) | 5,797 | 5.0 ms / 15.9 ms | 168.3 µs (-1.3%) | 5.5 ms / 19.5 ms | 0.0 ms | 25 MB | — | — | 0 | 0 of 0 | — |
| BugBuster, via Agent | 3,479 ms (-0.3%) | 5,749 | 5.0 ms / 16.8 ms | 170.0 µs (-0.3%) | 5.3 ms / 21.1 ms | 0.0 ms | 26 MB | 1.4 ms | — | 0 | 0 of 0 | — |
| BugBuster + log lines, direct | 4,875 ms (+39.7%) | 4,103 | 6.3 ms / 30.3 ms | 254.6 µs (+49.3%) | 16.7 ms / 36.1 ms | 288 ms | 31 MB | — | 5.4 MB | 22,000 | 0 of 0 | 22,000 of 22,000 |
| BugBuster + log lines, via Agent | 4,688 ms (+34.4%) | 4,266 | 6.2 ms / 27.5 ms | 244.0 µs (+43.1%) | 16.1 ms / 47.0 ms | 267 ms | 31 MB | 515 ms | 289.1 KB | 22,000 | 0 of 0 | 22,000 of 22,000 |
| OpenTelemetry (OTLP/protobuf) | 6,517 ms (+86.8%) | 3,069 | 7.5 ms / 45.2 ms | 329.6 µs (+93.3%) | 24.3 ms / 70.5 ms | 108 ms | 49 MB | — | 5.9 MB | 21,175 | 0 of 0 (825 spans dropped) | — |
| Sentry (errors only) | 5,415 ms (+55.2%) | 3,693 | 7.9 ms / 27.3 ms | 269.8 µs (+58.2%) | 11.3 ms / 39.3 ms | 3.4 ms | 32 MB | — | 176 B | 1 | 0 of 0 | — |
| Sentry + tracing (a transaction per request) | 9,726 ms (+178.7%) | 2,056 | 11.6 ms / 77.3 ms | 488.0 µs (+186.2%) | 25.2 ms / 77.5 ms | 84.3 ms | 41 MB | — | 570.5 KB | 833 | 0 of 0; transactions: 832, 21,168 dropped | — |

### some: 1 in 10 requests fails (10 kinds of error)

App CPU added per request: the median of 5 rounds, each against that round's no-telemetry run, with a 95% confidence interval.

| | App CPU added per request [95% CI] | Agent CPU per request |
|---|---:|---:|
| BugBuster, direct | +9.4 µs [−42.4, +45.5] | — |
| BugBuster, via Agent | +9.2 µs [−37.4, +11.4] | 3.0 µs |
| BugBuster + log lines, direct | +77.7 µs [+38.0, +126.9] | — |
| BugBuster + log lines, via Agent | +77.9 µs [+35.4, +101.6] | 26.8 µs |
| OpenTelemetry (OTLP/protobuf) | +189.5 µs [+167.9, +319.6] | — |
| Sentry (errors only) | +268.6 µs [+217.2, +304.3] | — |
| Sentry + tracing (a transaction per request) | +446.2 µs [+411.3, +661.9] | — |

| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Scheduling delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Log lines delivered |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| No telemetry | 3,469 ms | 5,765 | 4.9 ms / 16.8 ms | 168.5 µs | 5.5 ms / 19.3 ms | — | 22 MB | — | — | — | — | — |
| BugBuster, direct | 3,564 ms (+2.7%) | 5,612 | 5.2 ms / 17.3 ms | 174.6 µs (+3.6%) | 5.5 ms / 22.2 ms | 2.6 ms | 26 MB | — | 1.4 KB | 2 | 2,200 of 2,200 | — |
| BugBuster, via Agent | 3,602 ms (+3.8%) | 5,552 | 5.2 ms / 17.1 ms | 176.3 µs (+4.7%) | 5.5 ms / 24.4 ms | 4.4 ms | 26 MB | 60.8 ms | 727 B | 2 | 2,200 of 2,200 | — |
| BugBuster + log lines, direct | 4,758 ms (+37.1%) | 4,204 | 6.3 ms / 27.5 ms | 248.4 µs (+47.5%) | 15.0 ms / 30.8 ms | 269 ms | 32 MB | — | 5.4 MB | 22,002 | 2,200 of 2,200 | 22,000 of 22,000 |
| BugBuster + log lines, via Agent | 4,727 ms (+36.2%) | 4,231 | 6.4 ms / 27.9 ms | 245.5 µs (+45.7%) | 14.5 ms / 31.3 ms | 264 ms | 32 MB | 536 ms | 294.6 KB | 22,003 | 2,200 of 2,200 | 22,000 of 22,000 |
| OpenTelemetry (OTLP/protobuf) | 7,007 ms (+102.0%) | 2,854 | 8.1 ms / 49.5 ms | 357.9 µs (+112.5%) | 25.0 ms / 76.7 ms | 137 ms | 51 MB | — | 7.0 MB | 21,233 | 2,125 of 2,200 (767 spans dropped) | — |
| Sentry (errors only) | 8,692 ms (+150.5%) | 2,301 | 9.8 ms / 56.6 ms | 437.8 µs (+159.9%) | 21.0 ms / 57.1 ms | 88.8 ms | 37 MB | — | 701.6 KB | 571 | 570 of 2,200 (1,630 dropped, reported) | — |
| Sentry + tracing (a transaction per request) | 12,384 ms (+257.0%) | 1,615 | 14.1 ms / 93.5 ms | 623.0 µs (+269.8%) | 27.2 ms / 112 ms | 101 ms | 44 MB | — | 1.1 MB | 924 | 651 of 2,200 (1,549 dropped, reported); transactions: 284, 21,716 dropped | — |

### storm: every request fails, same error (an outage)

App CPU added per request: the median of 5 rounds, each against that round's no-telemetry run, with a 95% confidence interval.

| | App CPU added per request [95% CI] | Agent CPU per request |
|---|---:|---:|
| BugBuster, direct | +51.9 µs [+12.2, +82.8] | — |
| BugBuster, via Agent | +55.7 µs [+19.7, +76.4] | 3.1 µs |
| BugBuster + log lines, direct | +116.9 µs [+86.1, +129.3] | — |
| BugBuster + log lines, via Agent | +123.3 µs [+86.5, +183.5] | 25.6 µs |
| OpenTelemetry (OTLP/protobuf) | +377.9 µs [+342.1, +610.7] | — |
| Sentry (errors only) | +1732.8 µs [+1527.0, +2077.5] | — |
| Sentry + tracing (a transaction per request) | +1734.3 µs [+1672.7, +2148.1] | — |

| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Scheduling delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Log lines delivered |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| No telemetry | 3,050 ms | 6,557 | 4.4 ms / 14.2 ms | 148.0 µs | 4.4 ms / 20.4 ms | — | 22 MB | — | — | — | — | — |
| BugBuster, direct | 4,046 ms (+32.6%) | 4,943 | 5.9 ms / 18.9 ms | 199.9 µs (+35.1%) | 6.8 ms / 42.6 ms | 2.4 ms | 25 MB | — | 1.4 KB | 2 | 22,000 of 22,000 | — |
| BugBuster, via Agent | 4,140 ms (+35.7%) | 4,830 | 5.9 ms / 19.7 ms | 204.4 µs (+38.1%) | 8.3 ms / 40.5 ms | 4.1 ms | 26 MB | 62.6 ms | 733 B | 2 | 22,000 of 22,000 | — |
| BugBuster + log lines, direct | 5,233 ms (+71.6%) | 3,822 | 7.0 ms / 29.9 ms | 270.8 µs (+83.0%) | 15.5 ms / 44.9 ms | 256 ms | 32 MB | — | 5.4 MB | 22,002 | 22,000 of 22,000 | 22,000 of 22,000 |
| BugBuster + log lines, via Agent | 5,238 ms (+71.7%) | 3,818 | 7.1 ms / 29.9 ms | 271.2 µs (+83.2%) | 17.5 ms / 43.5 ms | 241 ms | 31 MB | 512 ms | 293.5 KB | 22,002 | 22,000 of 22,000 | 22,000 of 22,000 |
| OpenTelemetry (OTLP/protobuf) | 10,428 ms (+241.9%) | 1,918 | 13.2 ms / 64.4 ms | 526.8 µs (+256.0%) | 35.1 ms / 85.9 ms | 167 ms | 50 MB | — | 17.8 MB | 22,000 | 22,000 of 22,000 | — |
| Sentry (errors only) | 37,510 ms (+1129.7%) | 533 | 49.5 ms / 205 ms | 1876.8 µs (+1168.1%) | 95.8 ms / 286 ms | 91.1 ms | 40 MB | — | 1.3 MB | 1,006 | 1,005 of 22,000 (20,995 dropped, reported) | — |
| Sentry + tracing (a transaction per request) | 38,079 ms (+1148.4%) | 525 | 47.8 ms / 255 ms | 1907.1 µs (+1188.5%) | 86.4 ms / 284 ms | 93.6 ms | 43 MB | — | 1.6 MB | 1,408 | 1,245 of 22,000 (20,755 dropped, reported); transactions: 153, 21,847 dropped | — |
