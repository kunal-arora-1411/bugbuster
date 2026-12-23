# Testing and benchmarking BugBuster on an isolated machine

`feat/storm-benchmark` is the benchmarking branch. It holds every BugBuster benchmark, and the
setup that runs them on cores of their own, for the **Node, Python and Go** SDKs. This guide
covers how to test each SDK and how to benchmark it against OpenTelemetry on a clean Linux VM,
so the numbers come from a quiet machine and not a busy laptop.

| What | Where | Languages | Needs |
|---|---|---|---|
| SDK test suites | `packages/sdk-node`, `sdks/python`, `sdks/go` | Node, Python, Go | Docker (or each toolchain) |
| **Overhead benchmark, isolated:** the same orders API with no telemetry, with BugBuster and with OpenTelemetry, each process on its own cores | [`bench/docker`](bench/docker) runs [`bench/overhead`](bench/overhead) | Node, Python, Go | Docker, 8 cores |
| Error-storm benchmark: 50,000 errors, BugBuster against OpenTelemetry | [`bench/storm`](bench/storm) | Node | Node 22.15+, pnpm |
| Python error benchmark: BugBuster, Sentry and OpenTelemetry | [`bench/python-errors`](bench/python-errors) | Python | Docker, 14 cores |
| Go storm test: 50,000 errors counted without drops | `sdks/go/storm_test.go` | Go | Docker (or Go) |

---

## 1. Set up the VM

**Size.** 8 dedicated vCPUs and 16 GB of memory, compute-optimized and **not burstable**, for
example AWS `c7i.2xlarge`, GCP `c3-standard-8` or Azure `F8s v2`. Burstable instances (`t3`,
`e2`, `B`-series) run out of CPU credits halfway through and skew every number. The Python error
benchmark alone needs 14 cores: use a 16-vCPU machine for it (`c7i.4xlarge`).

**OS.** Ubuntu 24.04 LTS or Debian 12, with 30 GB of disk.

```bash
# Docker Engine with Compose v2 and BuildKit
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER" && newgrp docker
docker compose version            # v2.x

# git; Node and pnpm only for the storm benchmark (section 4)
sudo apt-get install -y git
```

**Keep it quiet.** Nothing else should run on the machine during a benchmark. Optionally fix the
CPU frequency so it does not change mid-run:

```bash
sudo apt-get install -y linux-tools-common linux-tools-$(uname -r)
sudo cpupower frequency-set -g performance    # not available on every cloud VM; skip if it fails
```

**Get the branch.**

```bash
git clone https://github.com/kunal-arora-1411/Debuginator.git bugbuster
cd bugbuster
git checkout feat/storm-benchmark
```

Before each benchmark session, write down the machine's details: they go at the top of your
results (section 7).

```bash
lscpu | grep -E 'Model name|^CPU\(s\)'; free -g | head -2; uname -r; docker version --format '{{.Server.Version}}'
```

---

## 2. Run the SDK tests

Run the tests before benchmarking: a benchmark of broken code measures nothing. Each command below
runs in a throwaway container, so the VM needs nothing but Docker.

### Go

```bash
docker run --rm -v "$PWD:/src:ro" -w /src/sdks/go golang:1.26-bookworm \
  sh -c 'gofmt -l . ; go vet ./... && go test -race -count=1 ./...'
```

Expected: `gofmt` lists no files, and every package prints `ok`. The SDK's error-storm test on its
own, with its counts:

```bash
docker run --rm -v "$PWD:/src:ro" -w /src/sdks/go golang:1.26-bookworm \
  go test -race -count=1 -run 'TestAStormIsCountedWithoutDrops' -v .
```

It logs `50000 counted, 0 dropped, 2 events built` (a few drops, under 50, are allowed).

### Python

```bash
docker run --rm -v "$PWD:/src:ro" ghcr.io/astral-sh/uv:python3.12-bookworm-slim sh -c '
  mkdir -p /tmp/w/packages && cp -r /src/sdks /tmp/w/ && cp -r /src/packages/types /tmp/w/packages/ &&
  cd /tmp/w/sdks/python && uv sync -q --frozen &&
  uv run ruff format --check . && uv run ruff check . && uv run mypy && uv run pytest -q -p no:cacheprovider'
```

Expected: ruff and mypy report no problems, and pytest prints `277 passed` (on this branch;
more as tests are added). To try other Python versions, change the image tag to
`python3.10-bookworm-slim` up to `python3.14-bookworm-slim`.

### Node

On the VM with Node 22.15+ and pnpm (`corepack enable`):

```bash
pnpm install && pnpm build
pnpm test:unit
pnpm test:integration
```

Expected: every test passes. If `test:integration` cannot download MongoDB (a firewall blocking
`fastdl.mongodb.org`), point it at a `mongod` you have: `MONGOMS_SYSTEM_BINARY=/path/to/mongod`.

---

## 3. The overhead benchmark, isolated (Node, Python, Go)

**The question it answers:** how much CPU, latency and memory does BugBuster add to a service,
compared with OpenTelemetry, in each language?

Each language has the same small orders API: [`service.mjs`](bench/overhead/service.mjs),
[`python/service.py`](bench/overhead/python/service.py) and [`go/main.go`](bench/overhead/go/main.go).
Each does the same work per request and fails the same share of requests. It runs in turn with no
telemetry, with BugBuster (direct, or through the Agent) and with OpenTelemetry (a server span per
request, exported over OTLP/protobuf, every setting at its default). The load is the same for
all: 2,000 warm-up requests, then 20,000 measured ones, 32 at a time.

It runs in four containers, each **pinned to its own cores**, so the load generator, the Agent
and the backend never compete with the service:

| Container | Runs | Cores |
|---|---|---|
| `app` | the service under test, a fresh process every run | 2, 3 |
| `agent` | the BugBuster Agent (Node), a fresh process every run | 4 |
| `collector` | the stand-in backend: counts what arrives | 5 |
| `loadgen` | the load and the runner | 6, 7 |

Cores 0 and 1 are left for the OS and Docker. On a machine with other core numbers, set
`APP_CPUS`, `AGENT_CPUS`, `COLLECTOR_CPUS` and `LOADGEN_CPUS`, for example `APP_CPUS=8,9`.

### Run it

A quick check first, about 5 minutes after the image builds (the first build takes 10 to 15
minutes):

```bash
BENCH_LANGS="python go" bench/docker/run.sh --runs 1 --scenarios storm
```

Then the full run, one language at a time or all three:

```bash
BENCH_LANGS=go     bench/docker/run.sh --runs 10     # about 15 minutes
BENCH_LANGS=python bench/docker/run.sh --runs 10     # about 40 minutes
BENCH_LANGS=node   bench/docker/run.sh --runs 10     # about 1.5 hours: both Node builds
BENCH_LANGS="node python go" bench/docker/run.sh --runs 10
```

The times are rough, on 8 vCPUs. Run it under `tmux` or `nohup` so a dropped SSH session does not
stop it. Results land in `bench/docker/results/results-<lang>.md`, with a `.json` of every run's
raw numbers. Progress (`[12/90] storm · otel · run 3`) shows while it runs.

| Option | |
|---|---|
| `BENCH_LANGS` | `node`, `python`, `go`, or several, space-separated. Default `node` |
| `--runs 10` | Rounds. Use at least 10 for numbers you publish; the confidence intervals say whether that was enough |
| `--scenarios clean,some,storm` | `clean`: no request fails. `some`: 1 in 10 fails, 10 kinds of error. `storm`: every request fails with the same error (an outage) |
| `--requests 20000` | Measured requests per run |
| `CONFIGS=none,otel,bugbuster` | Only these setups (each language's modes are below) |

| Setup (`CONFIGS` name) | Node | Python | Go |
|---|:-:|:-:|:-:|
| `none`: no telemetry, the baseline | ✓ | ✓ | ✓ |
| `bugbuster`: straight to the backend | ✓ | ✓ | ✓ |
| `bugbuster-agent`: through the Agent | ✓ | ✓ | ✓ |
| `bugbuster-logs`, `bugbuster-agent-logs`: also a log line per request | ✓ (request logs) | ✓ (`capture_logs=True`) | not yet |
| `bugbuster-grouped`, `bugbuster-agent-grouped`: request logs grouped per route | ✓ | — | — |
| `otel`: OpenTelemetry | ✓ | ✓ | ✓ |

Node runs each BugBuster setup in two builds, `start` (before the latency work, commit `380757d`)
and `now` (this checkout), and reports the change between them. Python and Go have one build,
`now`.

### What the results show

- **App CPU added per request, with a 95% confidence interval.** This is the headline number. Each
  round runs every setup back to back, and each is compared with that round's no-telemetry run, so
  a slow moment on the machine cancels out. An interval that does not cross zero is a real cost.
- **Agent CPU per request.** The Agent's own container, counted separately. Moving work to the
  Agent does not make it free.
- **The detailed table:** time for all requests, requests/s, latency p50/p99, event-loop delay
  (Node) or scheduling delay (Python, Go), final flush, peak memory, bytes sent, records the
  backend would store, **errors counted**, and log lines delivered.

**Scheduling delay** (Python and Go) is how late a thread or goroutine that sleeps 1 ms wakes up.
It is the counterpart of Node's event-loop delay. In Python it rises when an SDK's background
thread holds the global interpreter lock. In Go it rises with garbage collection.

### Check every run

| Check | Expected |
|---|---|
| *Errors counted* | **N of N** in every BugBuster row: nothing lost. OpenTelemetry rows say how many spans it dropped, if any |
| *Log lines delivered* (`-logs` setups) | All of them, or the drops counted in brackets |
| BugBuster *Records for the backend* in `storm` | A handful (counts and examples), against one per request for OpenTelemetry |
| BugBuster *Sent* in `storm` | Kilobytes, against megabytes for OpenTelemetry |
| Confidence intervals | Narrow next to the value. If an interval is as wide as the value, the machine was busy or the rounds were too few |

### Know what differs between languages

- **Compare setups within a language, not across languages.** Each language has its own
  baseline: the Python service is the standard library's threaded server, the Go one is
  `net/http` and Node's is `node:http`. A microsecond in Python is a smaller share of a request
  than in Go.
- **Python** runs Debian's Python 3.11 with OpenTelemetry 1.46.1. Every Python setup writes the
  same access-log line per request through `logging`, so the app's own logging is in the baseline;
  `-logs` measures only what sending it costs.
- **Go** builds with Go 1.26 and OpenTelemetry v1.48.0. Its errors are wrapped with
  `bugbuster.WithStack` where they happen, as the Go SDK's README says to. The Go SDK still speaks
  Agent protocol 1, one connection per batch, so its via-Agent numbers will change when it moves
  to protocol 2.
- **Python and Go are measured from this checkout,** not from a published release: the image
  installs `sdks/python` and builds against `sdks/go`.

To profile where the time goes (Node only), see [`bench/docker/README.md`](bench/docker/README.md).

---

## 4. The error-storm benchmark (Node)

50,000 errors, BugBuster against OpenTelemetry, as child processes on one machine (not
containers). It needs Node 22.15+ and pnpm on the VM.

```bash
pnpm install && pnpm build
pnpm bench:storm -- --runs 1 --scenarios storm --out my-quick.md     # about 1 minute
pnpm bench:storm -- --out my-results.md                              # 15 to 20 minutes
```

`--out` keeps the committed [`bench/storm/results.md`](bench/storm/results.md) for comparison; a
relative path is written inside `bench/storm/`. Other options: `--events 50000`, `--rate 10000`,
`--runs 5`, `--scenarios storm,incident,cardinality`,
`--sdks bugbuster,bugbuster-noloss,bugbuster-agent,otel,otel-noloss,otel-json`.

**Expected** in the `storm` scenario: OpenTelemetry sends about 38 MB in ~98 requests and 50,000
writes; BugBuster sends about 5 KB in 2 requests and 6 writes, and delivers all 50,000 errors.
No row says "lost" in `storm` or `incident`. BugBuster's max event-loop delay is tens of
milliseconds, not hundreds.

**Known open problem:** in `cardinality` (5,000 different errors) there is little to group, and
BugBuster costs more CPU and memory than OpenTelemetry. Its final flush pauses the event loop for
about 250 ms. See [`bench/storm/README.md`](bench/storm/README.md#what-it-found-latest-run).

---

## 5. The Python error benchmark (Python)

BugBuster, Sentry and OpenTelemetry, each set up as its own docs say, in steady errors, a storm,
many kinds of error, and a FastAPI app under uvicorn. Pins its processes to 14 cores.

```bash
docker build -t bb-pybench bench/python-errors
docker run --rm --network none -v "$PWD/out:/out" bb-pybench python run.py --runs 1 --parts storm   # a quick check
docker run --rm --network none -v "$PWD/out:/out" bb-pybench python run.py --runs 5                 # about 1.5 hours
```

Results go to `out/results.md`. **It installs BugBuster from PyPI** (`bugbuster-sdk==0.1.0` in
[`requirements.txt`](bench/python-errors/requirements.txt)), not from this checkout. To measure
the current SDK, change that line to the latest release (`bugbuster-sdk==0.2.0`). Read its
[README](bench/python-errors/README.md) for what the numbers mean: Sentry drops errors past its
queue of 100 by design, and BugBuster sends counts where the others send every occurrence.

---

## 6. If something goes wrong

| Symptom | Likely cause |
|---|---|
| `docker compose build` fails resolving the npm registry or `proxy.golang.org` | The VM's DNS. The build uses the host's network; check `getent hosts registry.npmjs.org` on the VM |
| `cpuset ... invalid argument` / `Requested CPUs are not available` | The VM has fewer than 8 cores. Set `APP_CPUS` and the others to cores it has |
| `no mode bugbuster-grouped for Python` | That setup exists only for Node. See the table in section 3 |
| `Python has one build, "now"` | `@start` is only for Node |
| `service exited 1` | The service crashed; its error is printed just above. For Go `at most 10 kinds of error` means a scenario asked for more |
| `Agent did not start` | The Agent's socket volume is stale: `docker compose -f bench/docker/compose.yaml down --volumes`, then rerun |
| A run hangs after `bugbuster-agent` | The Agent did not forward in time; rerun that language. If it repeats, look at `docker compose -f bench/docker/compose.yaml logs agent` |
| Wide confidence intervals, numbers jump between runs | Something else is using the CPU, or the VM is burstable. Check `top`, and use a dedicated, compute-optimized VM |
| `zstdDecompressSync is not a function` (storm benchmark) | Node older than 22.15 |
| `Cannot find module …/dist/…` (storm benchmark) | `pnpm build` was skipped or failed |

---

## 7. Record the results

`bench/docker/results/` is git-ignored, so a run never lands in a commit by accident. To keep
one, copy it next to the benchmark with the date and the VM type in the name, and commit it on
this branch:

```bash
mkdir -p bench/docker/published
cp bench/docker/results/results-python.md bench/docker/published/2026-12-python-c7i.2xlarge.md
cp bench/docker/results/results-python.json bench/docker/published/2026-12-python-c7i.2xlarge.json
```

Each report's **Machine** line names the CPU, the cores and the service's runtime. Add what it
cannot see: the cloud and instance type, the region, and whether the CPU frequency was fixed.
Results from different machines are not comparable with each other. Compare setups within one
report.
