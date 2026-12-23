# The overhead benchmark in Docker

[`bench/overhead`](../overhead) measures what BugBuster and OpenTelemetry add to a service's CPU
per request, for the Node, Python and Go SDKs. Run on a laptop, its numbers moved from run to run with the machine's speed, and
everything competed for the same cores. This runs the same benchmark in four containers, each on
cores of its own, and compares **the code before the latency work** with **the current code** in
the same run, round by round.

```bash
bench/docker/run.sh                                  # Node: every setup, 3 scenarios, 5 rounds
bench/docker/run.sh --runs 10 --scenarios clean,storm
BENCH_LANGS="python go" bench/docker/run.sh          # the Python and Go services
```

Results land in `bench/docker/results/` (`results-<lang>.md`, and a `.json` with every run's raw
numbers). The step-by-step guide for a VM, with the SDK tests, is [`TESTING.md`](../../TESTING.md). Needs Docker with Compose v2 and BuildKit, git, and bash (Git Bash on Windows).

## What it runs

| Container | Runs | Cores (default) | Memory |
|---|---|---|---:|
| `app` | the service under test (`bench/overhead/service.mjs`, `python/service.py` or the Go binary from `go/`), a fresh process every run | 2 (`APP_CPUS=2,3`) | 512 MB |
| `agent` | the BugBuster Agent, a fresh process every run; shares its socket with `app` through a volume | 1 (`AGENT_CPUS=4`) | 256 MB |
| `collector` | the stand-in backend (`bench/storm`'s collector) | 1 (`COLLECTOR_CPUS=5`) | 512 MB |
| `loadgen` | the load and the runner (`run.mjs --docker`) | 2 (`LOADGEN_CPUS=6,7`) | 512 MB |

Leave at least 2 more cores for the operating system and Docker: 8 in all. Building the image
needs about 2 GB of memory and 1.5 GB of disk. Cores are pinned (`cpuset`), not limited by quota:
a quota throttles in slices, which would show up as latency that is not the app's.

Python and Go are built from the working tree only: a virtualenv in `/opt/py` with OpenTelemetry
and this checkout's `sdks/python` installed, and the Go service in `/opt/go`, built with Go 1.26
against `sdks/go`. Each language is measured against its own no-telemetry run.

The image holds two builds of the Node code: `start` (default `380757d`, set with `START_COMMIT`), taken from git by
`run.sh`, and `now`, the working tree. The benchmark's own scripts always come from `now`, so only
BugBuster's version differs. `CONFIGS` picks the setups as `mode@version`; by default every mode in
both versions, plus no telemetry and OpenTelemetry once, and grouped request logs only in `now`
(the starting code does not have them).

## What it reports

- **App CPU added per request, with a 95% confidence interval.** Each round runs every setup back
  to back, and each setup is compared with that round's no-telemetry run; the median of those
  differences is reported, with a bootstrap interval. A slow or fast moment on the machine lands
  on both sides of a difference and cancels out.
- **`start` → `now`** for every mode run in both versions, the same way. An interval that does not
  cross zero is a real change.
- **The Agent's CPU,** from its container's own cgroup count, so a setup that moves work into the
  Agent is not counted as cheaper for it.
- The detailed table `bench/overhead` always printed: wall time, latency, event-loop pauses,
  memory, bytes, records, and every error and line accounted for.

## Where to run it

**On a laptop**, for comparisons within one run: `start` against `now`, or one setup against
another. Docker Desktop runs containers in a virtual machine, and the host still schedules its
virtual cores. On a CPU with fast and slow cores (Intel's P- and E-cores, as on the i5-13500H this
was written on), a pinned container can still land on either kind, so absolute microseconds move
between runs. Differences within a run stay fair: both sides face the same conditions.

**On a dedicated Linux machine**, for absolute numbers worth publishing: a VM with 8 dedicated
vCPUs and 16 GB, compute-optimized and not burstable (for example AWS `c7i.2xlarge`), CPU frequency
fixed. Server CPUs have one kind of core, and `cpuset` pins to real cores. Same command:

```bash
git clone <repo> && cd <repo> && bench/docker/run.sh --runs 10
```
