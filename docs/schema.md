# MongoDB Schema

Companion to [`architecture/ingest-pipeline.md`](architecture/ingest-pipeline.md) §8.4. This is
the concrete, as-implemented reference — the source of truth is
`packages/backend/src/db/collections/*.ts` and `packages/backend/src/db/control.ts`; this doc
exists so you don't have to reverse-engineer the schema from the code.

## Tenant isolation, structurally

```text
bugbuster_control                  <- one shared database
  orgs:         { orgId UNIQUE, name, dbName, createdAt, logRetentionDays?, disabled?, disabledAt?,
                  alerts?, alertState?, apiKeyHash? }
                                    <- apiKeyHash: legacy single key, copied into `keys` at startup
                                    <- alerts: { enabled, recipients[], services[], environments[],
                                                 includeStack, spikes?, since } (set on the admin
                                                 page; spikes absent = on)
                                    <- alertState: { sentAt[] (last hour), lastSentAt?, lastError?,
                                                     lastErrorAt?, leaseUntil? } (the sender's own)
  keys:         { keyId, orgId, name, keyHash UNIQUE, createdAt, lastUsedAt?, revokedAt? }
                                    <- several named keys per org; only the SHA-256 is stored
  admin_events: { at, action, orgId?, detail? }    <- the admin page's change history

bugbuster_org_<name>                <- one database PER organization
  issues, events, deploys, logs,    <- see below
  routes, metrics
```

A request resolves its API key against `bugbuster_control.keys` **before** touching any tenant
database (`packages/backend/src/db/control.ts` → `packages/backend/src/db/tenant.ts`). Every
collection call downstream operates on a `Db` handle bound to exactly one `dbName` — there is no
shared collection with an `org_id` filter to forget. See
`packages/backend/test/integration/cross-org-isolation.test.ts` for the test that verifies this
directly, not just "the response happened not to contain the other org's data."

## `issues` collection

**The stored document is not the same shape as the public `Issue` type** (`@bugbusterhq/types`).
`usersAffected`, `duration`, and `topEndpoints` are *derived* fields in the public API — computing
them exactly requires the raw underlying values, which the stored document keeps:

```text
issues:
  fingerprint       string, UNIQUE INDEX          <- the fold-merge upsert's key
  count             number                        <- exact, v1 (§4.2)
  userIdSet         string[]                      <- exact deduplicated set; usersAffected = .length
  endpointCounts    Record<string, number>        <- raw counts; top-K computed at read time
  durationSamplesMs number[]                      <- capped at the most recent 1000 (§ below)
  releases          string[]
  firstSeen         string (ISO datetime)
  lastSeen          string (ISO datetime), INDEXED (desc, for dashboard sort)
  exemplarRefs      { eventId, role }[]            <- capped at 6, enforced in application code
  adjustedCount     number, defaults 1.0           <- sampling weight (§5.2 — never omit this)
  title?            { type, message }              <- from the first stored example; message <= 500 chars
  services?         string[]                       <- every service (SDK `project`) it was seen in
  environments?     string[]                       <- every environment it was seen in
  alertPendingAt?   string (ISO datetime)          <- waiting for its email alert; see below
  alertServices?    string[]                       <- where the pending alert is about; see below
  alertEnvironments? string[]                      <- likewise
  placesTracked?    true                           <- created with complete services/environments
  hourly?           Record<hour, number>           <- events per clock hour (hours since epoch); last ~day
  rateTrackedSince? string (ISO datetime)          <- when `hourly` began for the issue
  lastSpikeAt?      string (ISO datetime)          <- when it last spiked (6-hour cooldown)
  spike?            { hourCount, usualPerHour }    <- the pending alert is a spike; see below
```

Indexes: `fingerprint` (unique), `(lastSeen -1, fingerprint -1)` for the default newest-first
list, `(services, lastSeen -1, fingerprint -1)` for the list filtered to one service, and a sparse
`alertPendingAt` index holding only issues whose alert hasn't been dealt with, and
`(title.type, title.message)` for the alert sender's search for an older issue that is the same
error under a new fingerprint.

**Email alerts.** `alertPendingAt` is set when an issue is created, in the same write, so no new
issue can be missed; and again the first time an existing issue appears in another environment or
service. Only issues created with `placesTracked` alert on reaching a new place: an older issue's
lists are incomplete, so its other environments would all look new. An empty list (an issue created
by a fold without example events) is not news either. `alertServices`/`alertEnvironments` record
where the alert is about (the creating fold's place, plus each new one), and the org's service and
environment filters are checked against them, not against everywhere the issue has been. The alert
sender (`src/alerts/notifier.ts`) sends the org's pending issues in one email and removes these
fields, or removes them without an email when the org's settings exclude the issue; either way only
where `alertPendingAt` is still the value it read, so a mark set during a send is kept for the next
one. `orgs.alertState.leaseUntil` lets only one backend process send an org's alerts at a time; a
run that finds it held leaves its issues to the holder, which looks for marks newer than its list
after releasing the lease and runs again for them.

**Spike alerts.** Each fold also adds its count to `hourly.<current hour>` in the same upsert, and
`rateTrackedSince` is set the first time (`$min`). Reading the issue as it was before the fold, ingest
compares this hour's count with the average of the 24 hours before (`src/alerts/spike.ts`): at least
20 events and at least 5 times that average, with at least a day since `rateTrackedSince` and 6
hours since `lastSpikeAt`, marks a spike. The mark is one conditional update that sets
`alertPendingAt`, `lastSpikeAt` and `spike`, and only applies when no other alert is pending, so a
pending `spike` always means the alert is about the spike alone; an issue reaching a new place while
its spike waits becomes that alert instead (`spike` is removed). The sender skips the twin check for
spikes and drops them for orgs with `alerts.spikes` false. Hours older than the 24 are removed as
folds land. All of this after the fold itself is best-effort: a failure never fails the request.
Issues
stored by an older backend get `title` and `services` from their example events the first time
they are read, written back once.

**Errors are grouped per service.** From SDK 0.3 the service name is part of the fingerprint, so the
same error in two services is two documents. `services` normally holds one name; it can hold
several for issues grouped by an older SDK, or for the shared overflow bucket.

**Why `durationSamplesMs` is capped, not unbounded:** percentiles are computed from the most
recent 1000 samples via `$push` + `$slice: -1000`, not the issue's entire lifetime. A bounded,
honestly-approximate choice — at pilot volume this cap is rarely hit at all.

**The atomic fold-merge upsert** (`upsertFoldDelta`) is one `updateOne` call per `FoldDelta`:
`$inc` for `count` and per-endpoint counts, `$addToSet` for `userIdSet`/`releases`/`services`,
`$push` for `durationSamplesMs`. A delta from an SDK before 0.3 carries no service; it is taken
from that delta's example events in the same request. Two things this function specifically guards against (found by the E2E test,
see `examples/demo-app/README.md`):

- An empty `endpointCounts` on the incoming delta means `$inc` never mentions that field at all,
  so `$setOnInsert` conditionally defaults it to `{}` — but *only* when there are no endpoint keys
  in this call, since MongoDB rejects an update touching both a dotted child path
  (`endpointCounts.checkout`) and its parent (`endpointCounts`) as a path conflict.
- Two concurrent upserts can both see "no matching document" and both attempt an insert; the
  unique index lets one succeed and the other gets `E11000`. The function catches that specific
  error and retries once as a plain update — without this, that occurrence's count is silently
  lost under concurrent writers.

## `issue_links` collection

Cause and effect between issues ([`root-cause-graph.md`](architecture/root-cause-graph.md) §5):
the edges of a graph whose nodes are `issues`.

```text
issue_links:
  cause       string    <- fingerprint that failed first (the service that was called)
  effect      string    <- fingerprint it caused (the service that called it)
  count       number    <- occurrences of `effect` that followed a `cause` failure in one request
  firstSeen   string
  lastSeen    string

  UNIQUE INDEX (cause, effect)   <- one atomic $inc upsert per pair, per fold delta
  INDEX (effect, count desc)     <- "what caused this", strongest first
  INDEX (cause, count desc)      <- "what did this cause"
```

Written from each fold delta's `causedBy`, right after the fold's own upsert. A self-link or a
malformed fingerprint is never stored. A link may name a `cause` with no issue in this database
(an `X-BB-Cause` heard from another org's service); reads drop those with a `$lookup` on `issues`.

## `events` collection

Resolves an early gap between `doc.md`'s informal "BugBuster event model" sketch and the
fold-first architecture that came later — this collection stores exactly that shape, lightly
extended:

```text
events:
  eventId       string, UNIQUE INDEX
  fingerprint   string, INDEXED             <- links back to its issue
  exemplarRole  first | last | slowest | one-per-release | one-novel-stack
  timestamp     string (ISO datetime)
  type          exception | message | span
  trace:        { traceId, spanId, parentSpanId? }
  service:      { name, version, environment }
  source:       { function, file, line }
  error?:       { type, code?, message, stacktrace }
```

Insertion is idempotent (`$setOnInsert` + upsert on `eventId`) — a retried send must not duplicate
the exemplar. Capped at ≤6 per fingerprint, enforced by `issues.ts`'s `addExemplarRef`, not by a
Mongo-level constraint (capped collections don't support a per-key limit).

Resolvable over the Query API via [`GET /issues/:fingerprint/exemplars`](api.md), which reads this
collection through `getExemplarsByIds`.

## `deploys` collection

```text
deploys:
  version      string, UNIQUE INDEX
  commitSha    string
  deployedAt   string (ISO datetime)
```

The raw material for git correlation (`doc.md` §8) — not yet wired into the Query API or an AI
layer; that's future scope, not v1.

## `logs` collection

One document per application log line. **Never folded** — the opposite of `issues`: for logs the
individual line, and its place in time, is the record.

```text
logs:
  logId       string, UNIQUE INDEX        <- time-sortable: 12 hex epoch-ms + 6 hex sequence + 8 hex random
  timestamp   Date                        <- when it HAPPENED (the app's clock); what users filter/sort by
  receivedAt  Date, TTL INDEX             <- when WE stored it (our clock); what retention expires on
  level       debug | info | warn | error
  message     string                      <- capped at 8 KB
  fields?     object                      <- structured context; keys sanitized; capped at 16 KB
  trace?      { traceId, spanId? }        <- links the line to the request (and to an issue's exemplars)
  service     { name, version, environment }
```

Both times are real BSON `Date`s (unlike the ISO strings elsewhere) because TTL indexes require it.

**Why two timestamps.** Retention must trust only our own clock. Expiring on `timestamp` would let a
client with a wrong clock write a line dated in the far future that is never deleted, or one dated
long ago that is deleted instantly. A far-future client timestamp (> 5 min ahead) is also replaced
with `receivedAt` at ingest so it cannot sit at the top of every view.

**Indexes** — each exists for a specific query:

| Index | Serves |
|---|---|
| `logId` (unique) | Idempotent ingest: a retried batch cannot duplicate lines. |
| `(timestamp -1, logId -1)` | The default view and cursor pagination (`logId` breaks ties within a millisecond). |
| `(service.name, timestamp -1, logId -1)` | "Only `billing-svc`" with the sort served by the index, no in-memory sort. |
| `(service.environment, timestamp -1, logId -1)` | "Only `production`", the same way; also lets the facets' distinct environments walk the index. |
| `(trace.traceId, timestamp -1, logId -1)` (partial) | "Everything this request did". Partial so lines with no trace don't bloat it. |
| `receivedAt` TTL (`receivedAt_ttl`) | Retention (default 1 day). With S3 archiving on, retention plus the grace days: a backstop, because the archiver deletes lines itself once they are uploaded. |

There is deliberately **no index on `level` or `message`**: level filters ride the time range, and
message search is a bounded case-insensitive substring scan over that range. A MongoDB text index
only matches whole stemmed words — not what anyone searching logs for `o_1042` or `ECONNRESET 10.0.3`
wants.

**Retention is a setting, not a migration.** The TTL is applied when a tenant database is first
used after a process start; changing `BUGBUSTER_LOG_RETENTION_DAYS` updates the existing index in
place (`collMod`), and `0` removes the TTL index entirely. An org can override the default with its
own `logRetentionDays` (set on the admin page).

**Compression.** A new `logs` collection is created with zstd block compression (log lines compress
well); an existing one keeps the compressor it was created with. `GET /admin/storage` reports which
one each collection uses.

**Trace ids.** `trace.traceId` is whatever the SDK put in the request context. From SDK 0.3 a new
trace is a W3C 32-hex id, and a request that came from another service keeps that service's trace
id, so one request's lines from several services share it.

**Scale note.** Every line is a document carrying several indexes. That is comfortable at the
volumes this project targets; if you reach the point where log ingest rather than error ingest
dominates the database, that is the signal (`ingest-pipeline.md` §10) to give logs their own store.

## `routes` collection

Grouped request logs (`packages/types/src/route.ts`): one document per **(service name,
environment, method, route, UTC minute)**. The SDK sends a `RouteDelta` per route per ~5 s window;
every delta whose window starts in the same minute is added into the same document.

```text
routes:
  service       { name, environment }       <- version is not part of the key: a deploy mid-minute stays one row
  method        string                      <- capped at 16 chars
  route         string                      <- the template ("/orders/:id"); capped at 512 chars
  minute        Date                        <- start of the UTC minute of windowStart (the app's clock); what queries filter on
  receivedAt    Date, TTL INDEX             <- when WE last added to it (our clock); what retention expires on
  count         number                      <- $inc
  statusCounts  { "<code>": number }        <- $inc per code
  latency:
    buckets     { "<bucket>": number }      <- $inc per exponential bucket (latencyBucket)
    sumMs       number                      <- $inc; for the exact average
    maxMs       number                      <- $max
```

**Only mergeable ingredients are stored.** Counts and histogram buckets add exactly, so any range
is answered by adding its minutes, and p50/p95/p99 are computed at query time
(`latencyPercentileMs`) from the added buckets. A stored percentile could never be combined with
another one.

**The write.** One unordered `bulkWrite` per ingest request, one upsert per document (deltas for the
same document in one batch are added together first): `$inc` the counts, `$max` the max, `$set`
`receivedAt`. Two concurrent first writes of a minute are settled by the unique index; the loser's
operations are run once more as plain updates, so no request is lost.

**Retries.** A route delta is an increment, like a fold, and carries no id, so it cannot be made
idempotent by itself (a content hash would not do: two hosts' health checks in the same window send
identical deltas, and dropping one would undercount). The processor orders it instead: log lines
(idempotent) first, then routes, then folds. A failed route write fails the request before any fold
counts, and the retry counts everything once. What remains: if a fold fails after the routes were
written, or the bulk write half-lands, the retry adds those route counts twice — a slightly high
request count for one minute, never a double-counted error.

**Indexes:**

| Index | Serves |
|---|---|
| `(service.name, service.environment, method, route, minute)` (unique) | The ingest upsert, race-free; and `GET /routes/series` for one route. |
| `minute -1` | `GET /routes` over a time range. |
| `(service.name, minute -1)` | The same, for one service. |
| `(service.environment, minute -1)` | The same, for one environment. |
| `receivedAt` TTL (`receivedAt_ttl`) | Retention: the org's log retention, applied and changed together with the `logs` TTL. |

**Size.** At most one document per route per minute per service and environment, whatever the
traffic: a service with 50 routes busy all day stores 72,000 small documents, where per-request
logging would store one line per request.

## `metrics` collection

Host metrics from the Agent (`packages/types/src/metric.ts`): one document per **(host, UTC
minute)**. The Agent samples the host every 15 s and sends one summary per minute, each gauge as
`{ min, avg, max }`.

```text
metrics:
  host          string                      <- os.hostname() or BUGBUSTER_AGENT_HOST; at most 255 chars
  minute        Date                        <- start of the UTC minute of windowStart (the host's clock); what queries filter on
  windowEnd     Date                        <- end of that minute; GET /metrics/hosts' lastSeen
  receivedAt    Date, TTL INDEX             <- when WE wrote it (our clock); what retention expires on
  samples       number                      <- readings in the minute (4 when the Agent ran all of it)
  uptimeSeconds number                      <- a reset is a reboot
  cpu           { cores, usagePct, load1, load5, load15 }     <- each a { min, avg, max } gauge but cores
  memory        { totalBytes, availableBytes, swapUsedBytes? } <- MemAvailable on Linux; no swap off Linux
  disks         [ { path, totalBytes, freeBytes } ]           <- at most 16
  agent         { queuedItems, spoolBytes, droppedItems }     <- the Agent's own health
```

**The write.** A summary is a complete value, not an increment, so it **replaces** the document for
its host and minute (one unordered `bulkWrite` of upserts per ingest request). A resent batch writes
the same documents again and nothing is counted twice, so metrics need none of the ordering care
routes and folds do. Two concurrent first writes of a minute are settled by the unique index, as
for `routes`.

**Retention.** Fixed at 7 days (`METRICS_RETENTION_DAYS`), not the org's log retention: these are
context for recent errors, and an org that keeps logs forever should not keep every minute of every
host forever with them.

**Indexes:**

| Index | Serves |
|---|---|
| `(host, minute)` (unique) | The ingest upsert; `GET /metrics` for one host; read backwards, each host's latest minute for `GET /metrics/hosts`. |
| `receivedAt` TTL (`receivedAt_ttl`) | Retention: 7 days. |

**Size.** One small document per host per minute: 1,440 per host per day, about 10,000 per host at
the 7-day retention.

## What's deliberately NOT here yet

Per `ingest-pipeline.md` §10's growth triggers: no durable log (writes go directly from the ingest
edge into these collections, no queue in between), no probabilistic sketches (the fields above are
exact, not HyperLogLog/DDSketch; the one exception is `routes`' fixed exponential latency histogram,
which is deterministic and adds exactly), no quota/rate-limit collections. See that section for the
specific measurement that brings each one back.
