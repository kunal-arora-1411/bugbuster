# Python error benchmark: results when no error repeats

Made by two runs of `run.py`, `all-new` on 2026-12-23 and `new-under-cap` on 2026-12-24. Medians of 5 runs, each in a new process, with the SDKs taking turns. What this measures: [README.md](README.md).

**Machine:** AMD EPYC 7713 64-Core Processor, Linux 6.8.0-151-generic, 4 cores, Python 3.12.16. **SDKs:** bugbuster-sdk 0.2.0, sentry-sdk 3.1.0, opentelemetry-sdk 1.46.1, and the BugBuster Agent built from this repo.

**Cores:** the app on [1], the collector and the Agent on [2], the load generator on [3]. Same AWS VM, live services on core 0.

## all-new: 50,000 errors, aiming for 10,000 a second

Every error a new kind: nothing repeats. Backend 0 ms away.

| SDK | Time per error: p50 | p99 | max | App CPU added, per error | Final flush | Whole storm took | Errors that arrived | Requests | Backend writes | Sent | Sent, gzipped | Peak memory added |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BugBuster | **49 µs** | 156 µs | 28.1 ms | 63 µs | 712.9 ms | 5.7 s | 50,000 | 5 | 2,712 | 2.3 MB | 141.8 KB | 22 MB |
| BugBuster, via Agent | **49 µs** | 153 µs | 24.4 ms | 63 µs | 720.1 ms | 5.7 s | 50,000 | 1 | 2,712 | 121.3 KB | 172.6 KB | 16 MB |
| Sentry | **3.6 ms** | 8.8 ms | 97.7 ms | 3.8 ms | 1.4 ms | 192.2 s | 50,000 | 50,000 | 50,000 | 117.0 MB | 117.1 MB | 35 MB |
| Sentry, without local variables and source lines | **945 µs** | 2.5 ms | 96.8 ms | 1.0 ms | 90.0 ms | 53.5 s | 17,470 (**32,530 lost**, 32,530 reported) | 17,471 | 17,470 | 20.6 MB | 20.6 MB | 36 MB |
| OpenTelemetry | **381 µs** | 4.4 ms | 96.7 ms | 511 µs | 27.5 ms | 27.4 s | 50,000 | 98 | 50,000 | 63.2 MB | 3.4 MB | 31 MB |

BugBuster kept about 1,350 of these errors apart. Its buffer holds 8 MB between two sends, 5 seconds apart; once it is full, errors of a kind not in it yet are counted together in one overflow issue. All 50,000 are counted, but most were only counted, which is much cheaper than recording a new error. See `new-under-cap` for that cost.

## new-under-cap: 1,000 errors, aiming for 1,000 a second

Every error a new kind, few enough to keep all of them. Backend 0 ms away.

| SDK | Time per error: p50 | p99 | max | App CPU added, per error | Final flush | Whole storm took | Errors that arrived | Requests | Backend writes | Sent | Sent, gzipped | Peak memory added |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BugBuster | **162 µs** | 286 µs | 1.4 ms | 704 µs | 519.9 ms | 1.5 s | 1,000 | 4 | 2,000 | 1.7 MB | 109.7 KB | 16 MB |
| BugBuster, via Agent | **162 µs** | 275 µs | 1.4 ms | 685 µs | 524.8 ms | 1.5 s | 1,000 | 1 | 2,000 | 90.0 KB | 130.9 KB | 12 MB |
| Sentry | **3.5 ms** | 5.7 ms | 7.4 ms | 3.6 ms | 1.4 ms | 3.7 s | 1,000 | 1,000 | 1,000 | 2.3 MB | 2.3 MB | 29 MB |
| Sentry, without local variables and source lines | **921 µs** | 1.8 ms | 3.8 ms | 1.1 ms | 98.8 ms | 1.2 s | 442 (**558 lost**, 558 reported) | 443 | 442 | 534.3 KB | 534.3 KB | 28 MB |
| OpenTelemetry | **401 µs** | 1.5 ms | 10.3 ms | 542 µs | 38.9 ms | 1.0 s | 1,000 | 2 | 1,000 | 1.3 MB | 70.3 KB | 24 MB |
