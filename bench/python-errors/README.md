# Python error benchmark

How much each SDK slows a Python app down when the app has errors, and how many of those errors
reach the backend. Compares BugBuster, Sentry and OpenTelemetry, each set up the way its own
documentation says to. The Python counterpart of the Node storm benchmark.

Results: [results.md](results.md).

## Run it

```bash
docker build -t bb-pybench bench/python-errors
docker run --rm --network none -v "$PWD/out:/out" bb-pybench python run.py --runs 5
```

It takes about an hour and a half, and writes `results.md` and `results.json` to `out/`. Try one
part with `--runs 1 --parts storm`. It pins the app, the backend and the load generator to their
own CPU cores, so it needs at least 14.

## What it does

The same failing code runs under every SDK: eight calls deep, with the kind of local variables a
web app has. `collector.py` stands in for all three backends. It counts the errors that arrive and
the bytes sent, and can be told to answer slowly.

| Part | Errors | What it shows |
|---|---|---|
| steady | 1,000 at 100 a second, 10 kinds, backend 50 ms away | An app with a few errors |
| storm | 50,000 at 10,000 a second, all one kind | An outage: one error over and over |
| many-kinds | 50,000 at 10,000 a second, 5,000 kinds | An outage with many different errors |
| web | A FastAPI app under uvicorn, one page that fails and one that does not | What users of the app notice |

"Time per error" is how long the call that reports an error holds up the app. "App CPU added" also
counts the SDK's background threads, which compete with the app for Python's global lock.

## Read the results with this in mind

- **They do not send the same thing.** BugBuster counts repeats of an error and sends the count
  with one example; Sentry and OpenTelemetry send every occurrence. The dashboard shows the same
  issue and count either way, but the others give you each occurrence to look at.
- **Sentry drops errors on purpose** when its queue of 100 unsent ones is full, and tells the
  backend how many. That is its default, not a fault of this setup. The faster "lean" setup fills
  the queue sooner, which is why it loses more.
- **Errors lost when the app stops are not counted here:** each run waits 8 seconds before
  stopping. BugBuster 0.1.0 and OpenTelemetry both lost the last few seconds of errors when uvicorn
  stopped (fixed for BugBuster by [#50](https://github.com/kunal-arora-1411/BugBuster/pull/50)).
  Sentry sent about a fifth of them.
- **OpenTelemetry** records each error on a span, as its FastAPI instrumentation does.
- **The healthy page measures per-request work, not error reporting.** Sentry's FastAPI integration
  wraps every request, and OpenTelemetry's FastAPI instrumentation records a span for each one.
  BugBuster does not look at requests yet, which is why it matches the baseline there; that will
  change once it links errors to requests.
- One laptop, under WSL2. Compare the SDKs with each other, not with numbers from other machines.
