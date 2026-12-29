# @bugbusterhq/agent

## Installing on a host (production)

```bash
curl -fsSL https://raw.githubusercontent.com/kunal-arora-1411/BugBuster/main/packages/agent/scripts/install.sh | sudo bash -s -- \
  --api-key <your-api-key> \
  --backend-url https://your-backend.example.com/ingest
```

Installs the Agent as a real systemd service (`bugbuster-agent`) — one per host, independent of
any application's own process manager (PM2, systemd unit for the app, etc.), so it survives app
deploys and restarts. Safe to re-run for upgrades. See `scripts/install.sh --help` for all
options (custom socket path, disk spool location, pinning a specific commit), and
`scripts/uninstall.sh` to remove it. Verify with `systemctl status bugbuster-agent` /
`journalctl -u bugbuster-agent -f`.

The required host-local daemon (v1) — see
[`docs/architecture/ingest-pipeline.md`](../../docs/architecture/ingest-pipeline.md) §6 and
blueprint plates 01/04/05B. Every backend-hosted SDK on a host talks to the one Agent running
there over a Unix domain socket; the Agent is the only thing that makes the network hop out.

## What it owns that the SDK deliberately doesn't

```
SDK(s) on this host --UDS--> UdsServer --merge--> AgentHttpClient --HTTPS--> backend
                                            |
                                     cross-process fold
                                     (the Agent's reason to exist)
```

- **Cross-process folding** (`merge-fold-deltas.ts`) — combines same-fingerprint deltas from every
  service on the host before the one outbound request, preserving the highest priority seen for
  each fingerprint so a "never-shed" signal from any one service survives the merge. From SDK 0.3
  the service name is part of the fingerprint, so this only ever merges a service with itself (its
  other processes on the host); two services' deltas stay separate issues.
- **Log forwarding** (`uds-server.ts`) — `log` items are forwarded as-is, *never* folded (a line is its
  own record), in batches capped at 512 KB so an outbound request can't exceed the backend's size
  limit. The Agent bounds its own memory: past `maxPendingLogs` (default 50,000 lines) or
  `maxPendingLogBytes` (default 64 MB), whichever comes first, it sheds debug/info first and keeps
  warn/error up to twice that, and every shed line is counted into the drop counters sent upstream —
  never silently lost.
- **TLS, retries, the circuit breaker** (`http-client.ts`, `circuit-breaker.ts`) — bounded jittered
  retries (5xx/network only, never 4xx), and a CLOSED/OPEN/HALF-OPEN breaker so a dead backend is
  failed against instantly rather than attempted per batch.
- **Compression** — plain zstd via Node's native `node:zlib` (no external dependency, no trained
  dictionary yet — see the implementation plan's toolchain notes on why).
- **Disk spool** (`spool.ts`) — batches that failed to send survive an Agent restart, bounded by a
  byte cap and TTL. Each flush replays it oldest first, deleting a batch only once the backend has
  accepted it, and leaves it untouched while the circuit breaker is open.
- **Host metrics** (`host-metrics.ts`) — see below.

## Host metrics

So an error can be read next to the state of the machine it happened on, the Agent reports the
host's CPU, memory, disk and uptime, with no application change. It samples every 15 s and sends one
summary per minute, each gauge as min, average and max (`max` keeps a short spike visible):

| What | Where it comes from |
|---|---|
| CPU usage %, load average (1/5/15 min), core count | `os.cpus()` (usage is the change between two readings), `os.loadavg()` |
| Memory total and available, swap used | `/proc/meminfo` (`MemAvailable`, not free memory); off Linux, `os.freemem()` and no swap |
| Disk total and free, per path | `fs.statfs` on each path (default `/`) |
| Uptime | `os.uptime()` — a reset shows a reboot |
| Agent health: queued items, dropped items, spool size | the Agent itself |

Metrics are context for errors and never cost them anything: priority 0, sent in a request of their
own after the errors and logs, never written to the disk spool, and not even attempted when the
errors of the same flush could not be sent. While the backend is unreachable the Agent holds at most
60 minutes of them in memory and drops the oldest first, counting each drop. A flush with only
metrics still goes out, so an idle host keeps reporting. The minute that is open when the Agent stops
is not sent.

Settings, in `/etc/bugbuster/agent.env` for an installed Agent (re-running `install.sh` rewrites
that file, so add them again after an upgrade):

| Variable | Default | |
|---|---|---|
| `BUGBUSTER_AGENT_METRICS` | on | `off` (or `false`, `0`, `no`) turns host metrics off. |
| `BUGBUSTER_AGENT_HOST` | `os.hostname()` | The name the host is listed under. |
| `BUGBUSTER_AGENT_DISK_PATHS` | `/` | Comma-separated paths whose filesystems to report, e.g. `/,/var/lib/mongo`. |

**Upgrade the backend first.** A backend from before metrics ignores them and still accepts
everything else, so a newer Agent keeps working against it, but its metrics are discarded. The
backend keeps them 7 days; see `GET /metrics/hosts` and `GET /metrics` in
[`docs/api.md`](../../docs/api.md), and the dashboard's Hosts view.

## Known v1 simplifications

- **One Agent serves one organization.** `AgentConfig.apiKey` is a single key, not per-connection —
  fine because a host's services all belong to one org at pilot scale (§10's growth triggers).
- **`FoldDelta.release` merges by "first seen," not as a set** — a fingerprint spanning a deploy
  boundary within one flush window keeps only one release's identity. Rare enough at pilot volume
  to not matter; the persisted issue's release history is built from many deltas over time, not
  from this one merge step.
- **The disk spool is tested through the Agent, not on its own** — `uds-server-spool.test.ts`
  covers a batch refused while the circuit breaker is open (spooled, then sent once the backend is
  back), a replay that leaves the spool untouched while the breaker is open, and every batch staying
  on disk until it is accepted; `host-metrics.test.ts` covers its size and eviction counts. A batch
  is deleted just after the backend accepts it, so an Agent killed in between sends it again on
  restart.

## Testing

```bash
pnpm test
```

The cross-process fold merge test in `test/unit/uds-server.test.ts` runs over a real local
Unix domain socket (or Windows named pipe, transparently) — not a mock.
