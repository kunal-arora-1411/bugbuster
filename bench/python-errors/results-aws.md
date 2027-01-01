# Python error benchmark: results

Made by `run.py` on 2026-12-23. Medians of 5 runs, each in a new process, with the SDKs taking turns. What this measures: [README.md](README.md).

**Machine:** AMD EPYC 7713 64-Core Processor, Linux 6.8.0-151-generic, 4 cores, Python 3.12.16. **SDKs:** bugbuster-sdk 0.2.0, sentry-sdk 3.1.0, opentelemetry-sdk 1.46.1, and the BugBuster Agent built from this repo.

**Cores:** the app on [1], the collector and the Agent on [2], the load generator on [3]. An AWS VM with 4 cores, running other live services on core 0 throughout, so not idle. The app has one core here, against two in the laptop run.

## steady: 1,000 errors, aiming for 100 a second

10 kinds of error, one dominant: an app with a few errors. Backend 50 ms away.

| SDK | Time per error: p50 | p99 | max | App CPU added, per error | Final flush | Whole storm took | Errors that arrived | Requests | Backend writes | Sent | Sent, gzipped | Peak memory added |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BugBuster | **86 µs** | 229 µs | 341 µs | 118 µs | 57.9 ms | 10.0 s | 1,000 | 2 | 40 | 35.5 KB | 3.7 KB | 12 MB |
| BugBuster, via Agent | **85 µs** | 223 µs | 287 µs | 102 µs | 7.6 ms | 10.0 s | 1,000 | 2 | 40 | 3.5 KB | 3.8 KB | 8 MB |
| Sentry | **2.6 ms** | 4.6 ms | 10.1 ms | 3.0 ms | 5.2 s | 15.2 s | 291 (**709 lost**, 709 reported) | 292 | 291 | 693.4 KB | 694.0 KB | 30 MB |
| Sentry, without local variables and source lines | **801 µs** | 1.2 ms | 3.3 ms | 1.2 ms | 5.2 s | 15.2 s | 293 (**707 lost**, 707 reported) | 294 | 293 | 352.6 KB | 352.6 KB | 28 MB |
| OpenTelemetry | **509 µs** | 777 µs | 1.8 ms | 629 µs | 92.7 ms | 10.1 s | 1,000 | 2 | 1,000 | 1.3 MB | 69.5 KB | 23 MB |

## storm: 50,000 errors, aiming for 10,000 a second

One error, repeated: a database timeout. Backend 0 ms away.

| SDK | Time per error: p50 | p99 | max | App CPU added, per error | Final flush | Whole storm took | Errors that arrived | Requests | Backend writes | Sent | Sent, gzipped | Peak memory added |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BugBuster | **47 µs** | 133 µs | 4.2 ms | 49 µs | 13.6 ms | 5.0 s | 50,000 | 1 | 2 | 1.9 KB | 816 B | 12 MB |
| BugBuster, via Agent | **47 µs** | 124 µs | 3.1 ms | 47 µs | 4.4 ms | 5.0 s | 50,000 | 1 | 2 | 843 B | 817 B | 10 MB |
| Sentry | **3.6 ms** | 8.4 ms | 24.4 ms | 3.8 ms | 1.3 ms | 190.6 s | 50,000 | 50,000 | 50,000 | 115.9 MB | 116.1 MB | 30 MB |
| Sentry, without local variables and source lines | **931 µs** | 2.1 ms | 8.5 ms | 1.0 ms | 89.6 ms | 51.5 s | 17,347 (**32,653 lost**, 32,653 reported) | 17,348 | 17,347 | 20.4 MB | 20.4 MB | 30 MB |
| OpenTelemetry | **375 µs** | 4.1 ms | 17.1 ms | 485 µs | 26.6 ms | 25.4 s | 50,000 | 98 | 50,000 | 62.7 MB | 3.0 MB | 24 MB |

## incident: 50,000 errors, aiming for 10,000 a second

10 kinds of error, one dominant (Zipf-weighted). Backend 0 ms away.

| SDK | Time per error: p50 | p99 | max | App CPU added, per error | Final flush | Whole storm took | Errors that arrived | Requests | Backend writes | Sent | Sent, gzipped | Peak memory added |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BugBuster | **47 µs** | 125 µs | 4.1 ms | 48 µs | 19.5 ms | 5.0 s | 50,000 | 1 | 20 | 17.8 KB | 1.8 KB | 13 MB |
| BugBuster, via Agent | **47 µs** | 119 µs | 4.1 ms | 47 µs | 9.3 ms | 5.0 s | 50,000 | 1 | 20 | 1.7 KB | 1.9 KB | 10 MB |
| Sentry | **3.6 ms** | 8.2 ms | 19.5 ms | 3.8 ms | 1.3 ms | 189.7 s | 50,000 | 50,000 | 50,000 | 116.6 MB | 116.8 MB | 29 MB |
| Sentry, without local variables and source lines | **943 µs** | 2.6 ms | 8.3 ms | 1.0 ms | 87.6 ms | 52.3 s | 17,380 (**32,620 lost**, 32,620 reported) | 17,381 | 17,380 | 20.5 MB | 20.5 MB | 30 MB |
| OpenTelemetry | **370 µs** | 3.9 ms | 19.4 ms | 481 µs | 26.6 ms | 25.2 s | 50,000 | 98 | 50,000 | 62.7 MB | 3.2 MB | 23 MB |

## many-kinds: 50,000 errors, aiming for 10,000 a second

5,000 kinds of error, evenly spread. Backend 0 ms away.

| SDK | Time per error: p50 | p99 | max | App CPU added, per error | Final flush | Whole storm took | Errors that arrived | Requests | Backend writes | Sent | Sent, gzipped | Peak memory added |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BugBuster | **48 µs** | 147 µs | 3.7 ms | 64 µs | 772.3 ms | 5.8 s | 50,000 | 5 | 2,712 | 2.3 MB | 141.9 KB | 21 MB |
| BugBuster, via Agent | **48 µs** | 175 µs | 5.1 ms | 68 µs | 726.4 ms | 5.7 s | 50,000 | 1 | 2,712 | 121.1 KB | 172.6 KB | 16 MB |
| Sentry | **3.6 ms** | 8.5 ms | 25.4 ms | 3.8 ms | 1.5 ms | 189.0 s | 50,000 | 50,000 | 50,000 | 117.2 MB | 117.3 MB | 36 MB |
| Sentry, without local variables and source lines | **948 µs** | 2.6 ms | 18.8 ms | 1.0 ms | 94.1 ms | 52.4 s | 17,331 (**32,669 lost**, 32,669 reported) | 17,332 | 17,331 | 20.5 MB | 20.5 MB | 36 MB |
| OpenTelemetry | **374 µs** | 4.1 ms | 22.7 ms | 506 µs | 26.7 ms | 26.6 s | 50,000 | 98 | 50,000 | 63.1 MB | 3.4 MB | 30 MB |

BugBuster kept about 1,350 of the 5,000 kinds apart. Its buffer holds 8 MB between two sends, 5 seconds apart; once it is full, errors of a kind not in it yet are counted together in one overflow issue. All 50,000 are counted, but most were only counted, which is much cheaper than recording a new error. See `new-under-cap` in [results-aws-new-errors.md](results-aws-new-errors.md) for that cost.

## web: a FastAPI app, with one uvicorn worker

p50 and p99 at 50 requests a second. Backend 50 ms away.

| SDK | Failing request: p50 | p99 | Most failing requests a second | Errors that arrived | Healthy request: p50 | p99 | Most healthy requests a second |
|---|---:|---:|---:|---:|---:|---:|---:|
| no telemetry (baseline) | 2.59 ms | 6.69 ms | 503 | — | 0.88 ms | 2.59 ms | 3,243 |
| BugBuster | 2.71 ms | 4.83 ms | 441 | 100% | 0.93 ms | 2.67 ms | 3,219 |
| BugBuster, via Agent | 2.71 ms | 7.64 ms | 443 | 100% | 0.87 ms | 2.03 ms | 3,417 |
| Sentry | 19.03 ms | 49.17 ms | 51 | 46% | 1.19 ms | 2.95 ms | 1,715 |
| Sentry, without local variables and source lines | 5.21 ms | 11.87 ms | 208 | 20% | 1.19 ms | 3.73 ms | 1,680 |
| OpenTelemetry | 4.41 ms | 13.82 ms | 245 | 100% | 1.32 ms | 3.80 ms | 1,164 |

The healthy-request columns measure the work each SDK does on every request, not error reporting. Sentry's FastAPI integration wraps every request, and OpenTelemetry's FastAPI instrumentation records a span for each one. bugbuster-sdk 0.2.0 does not look at requests, which is why it matches the baseline; the request middleware added since is not measured here.
