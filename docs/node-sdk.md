# Using BugBuster in your Node app

For a backend to report to, use the [quickstart](../README.md#quickstart) on your machine or
[host your own](self-hosting.md).

> **Python app?** FastAPI, Django, Flask and Celery are covered by the
> [Python SDK](../sdks/python/README.md). The rest of this page is about Node.

> **Using an AI coding agent?** [`docs/ai-agent-integration.md`](ai-agent-integration.md) has a
> ready-made prompt to paste into Claude Code, Cursor, Codex or Copilot in your service's
> repository. It does the steps below for you, on its own branch, without disturbing other open work.
> Already on 0.1 or 0.2? [`docs/upgrade-to-0.3.md`](upgrade-to-0.3.md) has the prompt for
> upgrading.

## 1. Get an API key

Create an organization on your backend (see [Managing organizations](self-hosting.md#managing-organizations-the-admin-page))
and take its **API key**. That key identifies your org on every request. Treat it like a password:
keep it in an environment variable or your secret manager, never in source control.

**Several microservices?** Use **one organization for the whole application**, not one per
service: the dashboard shows one organization at a time. Give each service its own named key on
the admin page (so you can revoke one without touching the others) and its own `project` name in
`init()`. Logs and issues from every service then appear together, with a **Service** column and
filter on both views.

## 2. Install the SDK

```bash
npm install @bugbusterhq/sdk-node
# or: pnpm add @bugbusterhq/sdk-node  /  yarn add @bugbusterhq/sdk-node
```

- **Node.js ≥ 20.** The package is ESM. From CommonJS, `require("@bugbusterhq/sdk-node")` works on
  Node ≥ 20.19 / ≥ 22.12 (which can `require()` ES modules); on older Node use `await import(...)`.
- **Application logs need `@bugbusterhq/sdk-node` ≥ 0.2.0.** 0.1.0 captures errors only.

## 3. Initialize once, at startup

```ts
import { init } from "@bugbusterhq/sdk-node";

export const bugbuster = init({
  project: "orders-api",                         // your service's name
  apiKey: process.env.BUGBUSTER_API_KEY!,        // from step 1
  environment: process.env.NODE_ENV ?? "production",
  release: process.env.GIT_SHA,                  // optional but recommended: ties issues to deploys

  // Only needed when this app runs WITHOUT an Agent (serverless/PaaS — see "Deploying" below):
  backendUrl: process.env.BUGBUSTER_BACKEND_URL,   // e.g. https://bugbuster.example.com/ingest
});
```

Create this **once per process** and import it where you need it. `init()` never throws into your
code at runtime and never blocks a request: captures go into an in-memory buffer and are sent in
the background every ~5 seconds. If the buffer fills or the network is down, data is dropped and
*counted* — your app is never slowed down or crashed by telemetry.

<details>
<summary><b>All <code>init()</code> options</b></summary>

| Option | Default | What it does |
|---|---|---|
| `project` | — (required) | Service name; also used as the log `service.name`. |
| `apiKey` | — (required) | Your organization's API key. |
| `environment` | `"production"` | Shown on every issue and log line; filterable in the dashboard. |
| `release` | — | Your version or commit SHA. Lets you see which release introduced an error. |
| `agentSocketPath` | `/var/run/bugbuster/agent.sock` | Where to look for the Agent. Checked once at `init()`. |
| `backendUrl` | — | Ingest URL for direct mode (used only when no Agent is found). |
| `minLogLevel` | `"info"` | `debug` / `info` / `warn` / `error`. Lower levels are discarded almost for free. |
| `flushMaxDelayMs` | `5000` | How often folded errors are sent. |
| `logFlushDelayMs` | `1000` | The longest a log line waits to be sent; a full batch goes sooner. |
| `shutdownFlushTimeoutMs` | `2000` | Upper bound on `shutdown()`, so it never delays a deploy. |
| `ringBufferBytes` | 8 MB | Memory cap for captured errors. |
| `logBufferBytes` | 4 MB | Separate memory cap for log lines waiting to be sent — a log flood can never evict an error. |
| `flushMaxBatchBytes` | 512 KB | Max size of one request; bigger flushes are split. |
| `maxLiveFingerprints` | 10,000 | Distinct error types folded per flush window. |

</details>

## 4. Capture errors

```ts
try {
  await chargeCard(order);
} catch (err) {
  bugbuster.captureException(err);
  throw err;
}

bugbuster.captureMessage("inventory below threshold");   // something worth knowing, not an Error
```

The SDK does **not** install global `uncaughtException` / `unhandledRejection` handlers for you
(that is your process's policy to decide). If you want them reported:

```ts
process.on("unhandledRejection", (reason) => bugbuster.captureException(reason));
process.on("uncaughtException", async (err) => {
  bugbuster.captureException(err);
  await bugbuster.shutdown();   // flush before exiting
  process.exit(1);
});
```

## 5. Express (or any Connect-style framework)

```ts
import express from "express";
import { createExpressIntegration } from "@bugbusterhq/sdk-node";
import { bugbuster } from "./bugbuster.js";

const bb = createExpressIntegration(bugbuster, {
  logRequests: { ignorePaths: ["/healthz"] },  // optional: one access-log line per request
  // logRequests: { group: true },  // or: per-route counts and latency, full lines only for
  //                                 // failed, slow and a few example requests (Routes view)
});

const app = express();
app.use(bb.requestHandler);          // FIRST, before any route: trace id per request + 5xx safety net
bb.instrumentConsole();              // console.error(err) / console.warn(...) become captured errors
// bb.instrumentConsole({ logs: true });  // ...and also ship console.log/info/debug as log lines

app.get("/orders/:id", (req, res) => {
  bb.log.info("order lookup", { orderId: req.params.id });   // carries this request's trace id
  res.json(/* ... */);
});

// your error middleware, LAST:
app.use((err, req, res, next) => {
  bb.captureException(err);
  res.status(500).send("Something went wrong");
});
```

`bb.requestHandler` also reports any 5xx response that nothing else reported (as a
`HandledHttpError`), without double-counting requests where you already called
`captureException`. Query strings are never logged.

### One request across several services

When service A calls service B while handling a request, B can join A's trace. Then
*What this request logged* (on an issue) and the Logs view's trace filter show the lines from both
services, in order, each labeled with its service. Two pieces, both in the SDK (0.3.0+):

- **Receiving:** `bb.requestHandler` continues the caller's trace when the request carries a W3C
  `traceparent` header (or an `X-Request-Id`). Nothing to set up.
- **Calling:** pass the trace on. For `fetch`, once at startup:

  ```ts
  bb.instrumentFetch();                                         // every fetch during a request
  bb.instrumentFetch({ propagateTo: ["http://auth-service"] }); // or only to your own services
  ```

  For axios, got or `http`, add the headers yourself:
  `axios.get(url, { headers: bb.traceHeaders() })`, or once with an interceptor:
  `axios.interceptors.request.use((c) => { Object.assign(c.headers, bb.traceHeaders()); return c; })`.

`traceparent` is the standard OpenTelemetry uses, so traces also continue through services
instrumented with it. Use `propagateTo` to keep trace ids from being sent to outside APIs.

### Which service caused it (0.4.0+)

When the database times out in `inventory`, `orders` fails because inventory did, and `checkout`
because orders did: three issues for one failure. With the same two pieces above in place, the
dashboard says so — *caused by …* on each symptom's row, and a **Cause and effect** block on the
issue with the likely root cause one click away. How it works without keeping every trace:

- A service answering a **traced** caller with a 5xx adds `X-BB-Cause: <fingerprint>` to the
  response: which issue it failed with. Browsers and outside clients send no `traceparent`, so they
  never get it. Turn it off with `createExpressIntegration(client, { causeHeader: false })`.
- An instrumented `fetch` reads that header, and every error the calling request captures after it
  is counted against that issue — inside the SDK's fold, so 50,000 failures still cost one record.
  For axios, got or `http`, report the response yourself: `bb.noteDownstreamResponse(res)`.

To see it with no app of your own, run three chained services against your backend:
`BUGBUSTER_API_KEY=<key> node examples/root-cause-demo/traffic.mjs` (after `pnpm build`).

Design: [`docs/architecture/root-cause-graph.md`](architecture/root-cause-graph.md).

## 6. Application logs

```ts
bugbuster.log.info("order placed", { orderId: "o_1042", total: 129.5 });
bugbuster.log.warn("slow query", { table: "invoices", durationMs: 2431 });
bugbuster.log.error("payment failed", { reason: err.message });
bugbuster.log.debug("cache miss", { key });     // dropped unless minLogLevel: "debug"
```

The second argument is structured `fields` — searchable context, not string-concatenated into the
message. Before anything leaves your process:

- **Secrets are redacted.** Values under keys like `password`, `token`, `secret`, `apiKey`,
  `authorization`, `cookie`, `ssn` (at any depth) become `[redacted]`; emails, bearer tokens and
  card-like numbers inside strings are scrubbed too.
- **Size is bounded.** Messages are capped at 8,192 characters and `fields` at 16 KB; circular references,
  `BigInt`, `Map`, `Error` and throwing getters are handled safely.

**Already using pino or winston?** Keep your logger calls; add a destination:

```ts
import pino from "pino";
import { createLogStream } from "@bugbusterhq/sdk-node";

const logger = pino(createLogStream(bugbuster));
// winston: new winston.transports.Stream({ stream: createLogStream(bugbuster) })
```

Logs are kept for 1 day by default (`BUGBUSTER_LOG_RETENTION_DAYS` on the backend, or a per-org
setting), and can be archived to S3 after that; see [Storage](self-hosting.md#storage).

## 7. Flush on shutdown

```ts
process.on("SIGTERM", async () => {
  server.close();
  await bugbuster.shutdown();   // sends what's buffered; never takes longer than ~2 s
  process.exit(0);
});
```

Without this, up to the last ~5 seconds of telemetry is lost on every deploy or restart.

Full SDK reference: [`packages/sdk-node/README.md`](../packages/sdk-node/README.md).
