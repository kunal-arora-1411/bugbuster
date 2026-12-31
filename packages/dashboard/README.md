# @bugbusterhq/dashboard

A read-only viewer for issues, logs, request routes and host metrics against the Query API (`docs/api.md`). Still no auth flow, no settings,
no build step, no framework — matching this project's own "build for validated need" principle
(see `docs/architecture/ingest-pipeline.md` §10) — but the single HTML file now carries real
day-to-day triage UX rather than a bare table + JSON dump, since that's a need real usage of this
dashboard already validated.

Times use the browser's time zone. Log dates change at local midnight. Exported error details include both UTC and local timestamps.

## Running it

```bash
pnpm dev
# open http://localhost:5173
```

Or simply open `src/index.html` directly in a browser — it's a single self-contained file with no
build step. Either way, enter the backend URL and an API key (stored only in that browser's
`localStorage`, never sent anywhere but the backend you point it at). The theme switch offers
System, Light and Dark.

## Applications

Each key you add is saved as an **application**: one organization on one backend, named after the
organization (`GET /whoami`). The name shows in the sidebar, the phone bar and the browser tab's
title (`Issues · Acme Checkout — BugBuster`), so it is always clear whose data is on screen.

- **Switching:** click the app's name at the top of the sidebar for the list of saved apps; picking
  one shows it at once. On a phone, tap the app's name in the top bar. Each tab remembers its own
  app (`sessionStorage`), so two tabs can show two apps.
- **Adding:** *Add application* in that menu, or in **Settings**. The key is checked with its
  backend before it is saved, so a mistyped, revoked or disabled key is never stored. Adding another
  key of an org that is already saved replaces that entry's key instead of listing the org twice.
- **Managing:** **Settings** lists every saved app with its host and the last characters of its key.
  *Rename* gives an app a local name (empty goes back to the org's name), *Remove* forgets one, and
  *Forget all* forgets every saved key in this browser. An app whose key has since been revoked, or
  whose org was disabled, is marked in the list.
- On a switch, everything the previous app loaded is cleared at once and its late answers are
  dropped, so one app's data never shows under another's name. Its service, environment and request
  filters are cleared; the time range, levels and count filter stay.
- The list lives only in this browser (`localStorage`). A key saved by an older version of the
  dashboard becomes the first app automatically. A backend from before `/whoami` still works: the
  key is checked against `/issues` and the app is named after its host.

## Issues view

- `GET /issues` on load and "Load more" (cursor-paginated), rendered as a table: issue (error type
  and message, fingerprint, first seen), service, events, users, release and last seen. Click a
  column header to sort the loaded issues by it.
- A filter bar: free-text search over message, fingerprint, release and service, and a count filter
  (all / exact / estimated). The line under the title sums up what is shown and whether every count
  is exact.
- **Service:** once issues come from more than one service, a Service column and filter appear.
  The filter is applied by the backend (`GET /issues?service=`), so paging stays within that
  service; its choices come from `GET /issues/facets`. With one service both stay hidden.
- Click a row to open its detail **inline, under the row** (click again or press Esc to close):
  events, users, first and last seen; request duration percentiles; the top endpoints; the
  service(s) and releases; example events (role, trace id, source location, error message and a
  copyable stack trace, via `GET /issues/:fingerprint/exemplars`); and *What this request logged*,
  the log lines of the failing request. When that request went through several services, each line
  is labeled with its service. The raw issue JSON is in a collapsible "Raw JSON" section.
- **Cause and effect** (`GET /issues/:fingerprint/causes`): when another service failed first in
  the same requests, a symptom's row says *caused by …*, and its detail shows the likely root cause
  (one click opens it), what caused this issue, and what it led to, each with a count and share.
  Hidden for issues with no links, and against an older backend.
- **Hosts at the time** (`GET /metrics/hosts`, `GET /metrics`): CPU and memory over the issue's
  window (a little padded, at most the last 24 hours before it was last seen) for up to five hosts
  that reported then (the ones heard from most recently, saying "5 of N" when there are more),
  with each one's fullest disk and whether it rebooted. Errors don't record their host yet, so
  these are lined up by time only, and the block says the host that failed may not be listed (it
  may run without the Agent). Hidden when no host reported in the window, and against an older
  backend. *Copy issue* includes the same, and waits at most 2 s for it.
- **Copy issue** copies everything above as one Markdown report, to paste into an AI coding agent
  or a ticket.
- Every count shows whether it is exact or a sampled estimate (Appendix A's FIDELITY invariant:
  never present a sampled count as unconditional truth).

## Logs view

A second tab (`#logs` is linkable) for application logs, newest first:

- **Filters:** free-text search (substring, case-insensitive), time range, service, environment,
  and level chips (debug / info / warn / error). Service and environment dropdowns are populated
  from `GET /logs/facets`.
- **Row detail:** click a line for the full multi-line message, version/environment, structured
  fields, and the log id. "Copy JSON" copies the exact stored record.
- **From an error to its logs:** every exemplar on an issue has a *View logs for this request*
  button; a line with a trace id has *Show everything in this request*. Both filter the stream to
  that one trace (shown as a removable chip) across all retained time.
- **Live:** polls every 3 s and merges new lines in at the top without reloading. It re-fetches 15 s
  of recent history each poll (lines arrive out of order) and de-duplicates by id. Best-effort by
  design: under a flood it follows the newest lines rather than guaranteeing every one — use the
  normal paged view for exact history. It pauses while the tab is hidden and keeps at most 2,000
  lines in memory.

## Routes view

A third tab (`#routes` is linkable) for grouped request logs: what a service sends when its Express
integration groups request logging (`logRequests: { group: true }`) instead of writing a line per
request.

- `GET /routes` for the chosen **time range, service and environment** (the same choices as the
  Logs view; the dropdowns list what the logs and the routes name). One row per method and route
  (service and environment under it when there is more than one): requests, the share answered
  with a 5xx, p50 / p95 / p99 and max latency. Most requested first; click a column header to
  sort. Shows at most the 500 most requested routes and says so when there are more.
- Percentiles are read from a latency histogram, so they are within about 9% of the true value;
  the summary line says so. Max and average are exact.
- Click a row to open its detail **inline, under the row** (click again or press Esc to close):
  requests, 5xx, average and max; p50 / p95 / p99; every status code with its count; and two
  sparklines over the time range (`GET /routes/series`), requests and p95 latency, each with a
  hover readout. Steps with 5xx answers are marked with a red tick under the requests line.
- **Open *service* logs** switches to the Logs view filtered to the route's service and environment
  over the same time range. It cannot narrow to the route itself: the full lines grouping keeps
  (failed, slow, and the first, last and slowest of each route) carry `fields.route` and
  `fields.kept`, but `GET /logs` cannot filter on fields yet. The detail says so.
- A backend from before routes existed answers 404; the view says the backend needs updating.

## Hosts view

A fourth tab (`#hosts` is linkable) for host metrics, which the Agent reports on its own (CPU,
memory, disk and uptime; see `packages/agent/README.md`).

- `GET /metrics/hosts`: one row per host, most recently heard from first, with its latest minute:
  CPU (average, with the highest reading in the tooltip), memory in use, the fullest disk and
  uptime. A host not heard from for 5 minutes is marked *Not reporting*; values of 90% or more are
  red.
- Click a row for its detail **inline, under the row** (click again or press Esc to close): the
  same figures, and sparklines over the chosen range (`GET /metrics`) for CPU, memory in use,
  load, swap, each disk, uptime (a drop is a reboot), and the Agent's own queue and drops. Each
  point is the highest reading of its step, so a short spike stays visible; hover for the time,
  the value and the average.
- A backend from before host metrics answers 404; the view says the backend needs updating.

Everything from the wire is rendered as text, never HTML — a log line is untrusted input, and a line
containing `<img onerror=...>` shows up literally.

## What it deliberately doesn't do

No live updates for issues, routes or hosts (only the Logs view's Live tail), no multi-org switcher, and no
write or management actions: organizations and keys are managed on the backend's `/admin` page.
Reasonable next additions once someone is using this daily and asking for them specifically.
