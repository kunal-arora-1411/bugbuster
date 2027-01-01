# BugBuster

**Self-hosted error monitoring for Node.js and Python that turns 50,000 repeats of an error into one
issue, before they leave your app.**

[![CI](https://github.com/kunal-arora-1411/BugBuster/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kunal-arora-1411/BugBuster/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@bugbusterhq/sdk-node?label=npm)](https://www.npmjs.com/package/@bugbusterhq/sdk-node)
[![PyPI](https://img.shields.io/pypi/v/bugbuster-sdk?label=pypi)](https://pypi.org/project/bugbuster-sdk/)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

![The BugBuster dashboard: 50,000 payment errors in one issue, then a failing checkout traced to a database timeout two services away, with that request's logs](docs/images/demo.gif)

**[Try the live demo](https://bugbuster.app/demo)**: the real dashboard with sample data, in your browser. Nothing to install.

- **Folds error storms in the SDK.** Repeats become one issue with an exact count and a few full
  examples, so an outage doesn't flood your network or your database.
- **Finds the service that failed first.** Symptoms in other services say what caused them.
- **Keeps logs next to errors.** Go from an error to everything that request logged, in every
  service it passed through.
- **Emails you** about new errors and about known ones that spike.
- **Runs on your own servers:** a Node service and MongoDB. MIT licensed.

## Quickstart

With [Docker](https://docs.docker.com/get-docker/) running:

```bash
git clone https://github.com/kunal-arora-1411/BugBuster.git
cd BugBuster
docker compose up --build
```

After a minute or two, open **<http://localhost:5173>**: the dashboard is connected and has sample
errors from five services. Now send one of your own, from another terminal in an empty folder:

```bash
npm install @bugbusterhq/sdk-node
```

```js
// hello.mjs
import { init } from "@bugbusterhq/sdk-node";

const bugbuster = init({ project: "my-app", apiKey: "demo-api-key", backendUrl: "http://localhost:8080/ingest" });
bugbuster.captureException(new Error("Hello from my app"));
await bugbuster.shutdown(); // send now, instead of within 5 seconds
```

Run `node hello.mjs` and press **Refresh** in the dashboard. To see another storm, run
`docker compose exec demo node examples/quickstart/storm.mjs`. `docker compose down -v` removes
everything.

**Next:** [use it in your Node app](docs/node-sdk.md) · [in your Python app](sdks/python/README.md) ·
[host the backend](docs/self-hosting.md) · [have an AI coding agent add it](docs/ai-agent-integration.md)

## How much it saves

50,000 identical errors at 10,000/s, median of 5 runs, same machine and collector for both, default
settings ([`bench/storm`](bench/storm)):

| | Sent | Sent, gzipped | Backend writes | Errors counted | App CPU added | Longest event-loop freeze |
|---|---:|---:|---:|---:|---:|---:|
| OpenTelemetry (OTLP/protobuf, one span per failed request) | 38.4 MB | 2.4 MB | 50,000 | 50,000 | 1.75 s | 54 ms |
| BugBuster, direct | **4.9 KB** | **1.5 KB** | **6** | 50,000 | 1.41 s | 37 ms |
| BugBuster, via the Agent | **985 B** | **981 B** | **5** | 50,000 | 1.38 s | 13 ms |

That is about **1,600× less data than OpenTelemetry with both gzipped**, and 5–6 database writes
instead of 50,000, with nothing dropped.

**Where it does not hold:** this is the best case, one error repeated. With 5,000 different kinds of
error there is little to group: BugBuster still sends a third of OpenTelemetry's bytes (gzipped), but
uses more CPU and memory, and its flush pauses the event loop for about 250 ms. Every scenario is in
[`bench/storm`](bench/storm).

## How it fits together

```text
your Node app  ── @bugbusterhq/sdk-node: capture → fingerprint → fold (errors) / buffer (logs)
     │
     │  Unix socket (same host)                     … or direct HTTPS, when no Agent can run
     ▼                                                  (serverless / PaaS — see below)
BugBuster Agent ── one per host: merges every service's batches, compresses, retries, spools
     │
     │  HTTPS  POST /ingest   (Authorization: Bearer <API key>)
     ▼
Backend ── one MongoDB database per organization  ── Query API  ──▶  Dashboard
```

Two kinds of telemetry travel the same pipeline, treated oppositely on purpose:

- **Errors are folded.** Identical errors collapse into one *issue* with a count, plus a few full
  example events (first, last, slowest, one per release, ...).
- **Logs are not.** `client.log.info("order placed", { orderId })` is stored as its own line —
  searchable by text, level, service, environment and time, with a live tail.

They meet at the **trace id**: every log line written during a request carries the same id as the
errors that request raised, so the dashboard jumps from an error straight to everything that
request logged, in every service it passed through.

<details>
<summary><b>Architecture diagram</b></summary>

![BugBuster error telemetry architecture — capture, process, store, analyze, resolve](docs/architecture/error-telemetry-architecture.png)

Solid-outlined boxes are built and running today (v1); dashed boxes — Kafka/Redpanda, sketch
aggregation, the AI Debugger, Slack/webhook alerts — are the documented scale-up path, not built
yet ([`ingest-pipeline.md`](docs/architecture/ingest-pipeline.md) §10 says what triggers each).

</details>

## Using BugBuster in your app

- **Node.js:** [`docs/node-sdk.md`](docs/node-sdk.md) covers setup, Express, logs, tracing a request
  across services, and every option.
- **Python:** [`sdks/python`](sdks/python/README.md) covers FastAPI, Django, Flask, Celery and scripts.
- **Go:** [in progress](sdks/go/README.md).

## Self-hosting the backend

You need Node.js ≥ 22.15 or Docker, and a MongoDB (a free Atlas cluster works).
[`docs/self-hosting.md`](docs/self-hosting.md) covers running it, configuration, organizations and API
keys, email alerts, storage, and archiving logs to S3.

## Deploying: the Agent and where your app runs

On your own servers, one small Agent per host merges, compresses and retries for every service. On
serverless and PaaS, the SDK sends directly. [`docs/deploying.md`](docs/deploying.md) helps you choose
and has the install command.

## Seeing your data

### Dashboard

The dashboard is a single HTML file with no build step:
[`packages/dashboard/src/index.html`](packages/dashboard/src/index.html). Open it in a browser (or
run `pnpm --filter @bugbusterhq/dashboard dev` and go to <http://localhost:5173>). Enter your
backend's URL (it defaults to `http://localhost:8080`) and your **API key**.

- **Issues** — every error type with its count, users affected, durations, top endpoints and
  example events (with stack traces). A badge shows whether the count is exact or sampled. With
  more than one service, a **Service** column and filter appear; the same error in two services is
  two issues. An issue opens under its row with the failing request's log lines (from every service
  it went through) and a **Copy issue** button that copies it all as one report for an AI agent.
  `#issues/<fingerprint>` links straight to one issue, which is what alert emails use.
- **Logs** — search, filter by level / service / environment / time, **Live** tail, and from any
  error example: *View logs for this request*.

Your API key is stored only in that browser's `localStorage` and sent only to the backend URL.

### Query API

```bash
KEY=$BUGBUSTER_API_KEY
API=https://bugbuster.example.com

curl -H "Authorization: Bearer $KEY" "$API/issues?limit=20"
curl -H "Authorization: Bearer $KEY" "$API/issues/<fingerprint>/exemplars"
curl -H "Authorization: Bearer $KEY" "$API/logs?level=error&q=payment&limit=50"
```

Every backend also serves interactive docs at **`/docs`** (Swagger UI: click *Authorize*, paste a
key, then *Try it out*) and the OpenAPI 3.1 document at `/openapi.json`. A copy is committed at
[`docs/openapi.json`](docs/openapi.json) for Postman or client generators; the prose reference is
[`docs/api.md`](docs/api.md).

## Repo map and design docs

| Package | Role |
|---|---|
| [`packages/types`](packages/types) | The wire-format contract (envelope, event, issue, log, config) shared by every package. |
| [`packages/sdk-node`](packages/sdk-node) | The SDK inside your Node process: the hot path (<5 µs), fingerprinting, the in-process fold, logs. |
| [`sdks/python`](sdks/python) | The Python SDK: reports the errors a Python app logs. |
| [`packages/agent`](packages/agent) | The host-local daemon: cross-process merge, compression, retries, circuit breaker, disk spool. |
| [`packages/backend`](packages/backend) | Ingest + Query API; resolves each request to its org's own MongoDB database first. |
| [`packages/dashboard`](packages/dashboard) | Read-only viewer for issues and logs — one HTML file, no build step. |
| [`examples/demo-app`](examples/demo-app) | An instrumented Express app plus the real end-to-end test. |

The whole system in one file — every stage, wire field, endpoint, env var, collection, index and
limit, plus what is deliberately missing:

- [`DEBUGINATOR.md`](DEBUGINATOR.md) — the complete technical reference.

Why it's built this way — read before changing the core:

- [`docs/architecture/ingest-pipeline.md`](docs/architecture/ingest-pipeline.md) — the full
  design: hot-path budget, the fold, sampling, the Agent, backpressure, and §10's growth triggers
  (what's deliberately not built yet, and the measurement that would bring each piece in).
- [`docs/architecture/bugbuster-blueprint.html`](docs/architecture/bugbuster-blueprint.html) — the
  same architecture as eight drawn plates (open in a browser).
- [`docs/glossary.md`](docs/glossary.md) — plain-English definitions of every term used here.
- [`docs/architecture/root-cause-graph.md`](docs/architecture/root-cause-graph.md) — finding the
  root cause across services from folded data: the `X-BB-Cause` header and the issue graph.
- [`bench/storm`](bench/storm) — the error-storm benchmark against OpenTelemetry: method,
  fairness notes, and the latest results. To run it and check its numbers on your own machine:
  [`TESTING.md`](TESTING.md).
- [`bench/overhead`](bench/overhead) — the same service with no telemetry, with BugBuster and
  with OpenTelemetry: what each adds per request, and where that time goes, step by step.
- [`docs/api.md`](docs/api.md) · [`docs/schema.md`](docs/schema.md) — the Query API and the
  MongoDB schema.

To run the pipeline from source, run the tests, or publish a release, see
[`docs/development.md`](docs/development.md).

## Contributing

BugBuster is open source and there's plenty to build — from small fixes to the roadmap pieces
drawn dashed in the diagram above. Start with
[`good first issue`](https://github.com/kunal-arora-1411/BugBuster/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)
and read [CONTRIBUTING.md](CONTRIBUTING.md) for setup and the PR process. Please follow the
[Code of Conduct](CODE_OF_CONDUCT.md), and report security issues privately as described in
[SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
