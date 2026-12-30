# Python error benchmark

How much each SDK slows a Python app down when the app has errors, and how many of those errors
reach the backend. Compares BugBuster (sending directly, and through a real BugBuster Agent),
Sentry and OpenTelemetry, each set up the way its own documentation says to. The Python counterpart
of the Node storm benchmark, with the same scenarios.

Results:

- [results-aws.md](results-aws.md): bugbuster-sdk 0.2.0 on an AWS VM, direct and via the Agent.
- [results-aws-new-errors.md](results-aws-new-errors.md): the same setup, when no error repeats.
- [results.md](results.md): an earlier run of bugbuster-sdk 0.1.0 on a laptop.

## What it found

On the AWS VM, the app on one core:

| | BugBuster | OpenTelemetry | Sentry | Sentry, lean |
|---|---:|---:|---:|---:|
| One error, repeated: time per error (p50) | **47 µs** | 375 µs | 3.6 ms | 931 µs |
| One error, repeated: app CPU per error | **49 µs** | 485 µs | 3.8 ms | 1.0 ms |
| Every error new: time per error (p50) | **162 µs** | 401 µs | 3.5 ms | 921 µs |
| Every error new: app CPU per error | 704 µs | **542 µs** | 3.6 ms | 1.1 ms |

- **BugBuster's big lead is on repeated errors,** which it only counts: an outage, where it holds
  the app up 8 times less than OpenTelemetry and 20 to 77 times less than Sentry.
- **A new error costs it about 14 times more CPU than a repeat.** The app still waits less than with
  the others, because most of that work happens on a background thread, but the total CPU is higher
  than OpenTelemetry's.

"Every error new" is `new-under-cap`; `all-new` is a flood that overflows BugBuster's buffer.

## Run it

From the root of the repo, which the image needs for the Agent:

```bash
docker build -t bb-pybench -f bench/python-errors/Dockerfile .
docker run --rm --network none -v "$PWD/out:/out" bb-pybench python run.py --runs 5
```

It takes about two hours, and writes `results.md` and `results.json` to `out/`. Try one part with
`--runs 1 --parts storm --sdks bugbuster,otel`. It pins the app, the backend and the load generator
to their own CPU cores: by default 2–3, 6–9 and 12–13. On a smaller machine, set them with
`BENCH_APP_CORES`, `BENCH_COLLECTOR_CORES` and `BENCH_LOAD_CORES` (for example `-e
BENCH_APP_CORES=1`), and say what else the machine was doing with `--note`.

## What it does

The same failing code runs under every SDK: eight calls deep, with the kind of local variables a
web app has. `collector.py` stands in for all three backends. It counts the errors that arrive and
the bytes sent, and can be told to answer slowly.

| Part | Errors | What it shows |
|---|---|---|
| steady | 1,000 at 100 a second, 10 kinds, backend 50 ms away | An app with a few errors |
| storm | 50,000 at 10,000 a second, all one kind | An outage: one error over and over |
| incident | 50,000 at 10,000 a second, 10 kinds, one dominant | An outage and its knock-on errors |
| many-kinds | 50,000 at 10,000 a second, 5,000 kinds | Little to group, and more kinds than BugBuster's buffer holds |
| all-new | 50,000 at 10,000 a second, every one a new kind | A flood where nothing repeats |
| new-under-cap | 1,000 at 1,000 a second, every one a new kind | What a new error costs, when none are only counted |
| web | A FastAPI app under uvicorn, one page that fails and one that does not | What users of the app notice |

`all-new` and `new-under-cap` run only when named: `--parts all-new,new-under-cap`.

"Time per error" is how long the call that reports an error holds up the app. "App CPU added" also
counts the SDK's background threads, which compete with the app for Python's global lock. "Final
flush" is how long sending what is left takes when the app is done. "Backend writes" is what a
backend would have to store: for BugBuster, one record per count plus the example events it keeps
(at most 6 per issue); for the others, one per error.

**Via Agent:** the app writes to a real BugBuster Agent over its Unix socket, built from this repo
(the one on npm predates Agent protocol 2), and the Agent merges, compresses and sends. Its own CPU
and memory are not in the app's numbers, as in the Node benchmark: it is a separate process, one
per host. Its bytes are as sent, zstd-compressed.

## Read the results with this in mind

- **They do not send the same thing.** BugBuster counts repeats of an error and sends the count
  with one example; Sentry and OpenTelemetry send every occurrence. The dashboard shows the same
  issue and count either way, but the others give you each occurrence to look at.
- **For BugBuster, "arrived" means counted.** Its buffer holds 8 MB between two sends, which was
  about 1,350 different errors here. Past that, errors of a kind not in the buffer yet are counted
  together in one overflow issue. That happens in `many-kinds` and `all-new`, so their times are
  mostly the cost of counting; `new-under-cap` is the cost of a new error.
- **Every SDK runs on its defaults.** Busy apps often turn Sentry's or OpenTelemetry's sampling on,
  which would make them cheaper; no row here does.
- **The stand-in backend is faster than a real one:** it never rate-limits, and outside `steady` and
  `web` it answers at once.
- **Sentry drops errors on purpose** when its queue of 100 unsent ones is full, and tells the
  backend how many. That is its default, not a fault of this setup. The faster "lean" setup fills
  the queue sooner, which is why it loses more.
- **Errors lost when the app stops are not counted here:** each run waits 8 seconds before
  stopping. BugBuster 0.1.0 and OpenTelemetry both lost the last few seconds of errors when uvicorn
  stopped (fixed for BugBuster by [#50](https://github.com/kunal-arora-1411/Debuginator/pull/50)).
  Sentry sent about a fifth of them.
- **OpenTelemetry** records each error on a span, as its FastAPI instrumentation does.
- **The healthy page measures per-request work, not error reporting.** Sentry's FastAPI integration
  wraps every request, and OpenTelemetry's FastAPI instrumentation records a span for each one.
  bugbuster-sdk 0.2.0 does not look at requests, which is why it matches the baseline there. The
  request middleware added since is not measured here.
- One laptop, under WSL2, and one AWS VM with 4 cores that was running other services. Compare the
  SDKs with each other in one run, not with numbers from other machines.
