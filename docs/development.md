# Developing and releasing BugBuster

## Developing BugBuster locally

Run the whole pipeline on your machine — SDK → Agent → backend → MongoDB → dashboard, nothing
mocked.

**Prerequisites:** Node.js ≥ 22.15, pnpm 10+, and Docker (or any MongoDB on `localhost:27017`).

```bash
pnpm install
pnpm build
docker compose -f infra/docker-compose.yml up -d     # MongoDB

cd packages/backend
pnpm create-org org_demo "Demo Org" bugbuster_org_demo demo-api-key
cd ../..
```

Then three terminals:

```bash
# A — backend
cd packages/backend
BUGBUSTER_CONTROL_DB_URI=mongodb://localhost:27017 PORT=8080 pnpm start
```

<details>
<summary>Terminal A — backend (Windows PowerShell)</summary>

```powershell
cd packages/backend
$env:BUGBUSTER_CONTROL_DB_URI = 'mongodb://localhost:27017'
$env:PORT = '8080'
pnpm start
```

</details>

```bash
# B — Agent  (Windows: BUGBUSTER_AGENT_SOCKET=\\.\pipe\bugbuster-agent)
cd packages/agent
BUGBUSTER_AGENT_SOCKET=/tmp/bugbuster-agent.sock \
BUGBUSTER_BACKEND_URL=http://localhost:8080/ingest \
BUGBUSTER_API_KEY=demo-api-key \
pnpm start
```

<details>
<summary>Terminal B — Agent (Windows PowerShell)</summary>

```powershell
cd packages/agent
$env:BUGBUSTER_AGENT_SOCKET = '\\.\pipe\bugbuster-agent'
$env:BUGBUSTER_BACKEND_URL = 'http://localhost:8080/ingest'
$env:BUGBUSTER_API_KEY = 'demo-api-key'
node dist/index.js
```

</details>

```bash
# C — the instrumented demo app
cd examples/demo-app
BUGBUSTER_API_KEY=demo-api-key BUGBUSTER_AGENT_SOCKET=/tmp/bugbuster-agent.sock pnpm dev
```

<details>
<summary>Terminal C — demo app (Windows PowerShell)</summary>

```powershell
cd examples/demo-app
$env:BUGBUSTER_API_KEY = 'demo-api-key'
$env:BUGBUSTER_AGENT_SOCKET = '\\.\pipe\bugbuster-agent'
pnpm dev
```

</details>

Generate telemetry and look at it:

```bash
curl http://localhost:3000/throw          # twice → ONE issue with count 2 (that's the fold)
curl http://localhost:3000/throw
curl http://localhost:3000/orders/42      # a normal request — logged, not folded
curl http://localhost:3000/checkout       # an error plus the log lines leading up to it

curl -H "Authorization: Bearer demo-api-key" http://localhost:8080/issues
curl -H "Authorization: Bearer demo-api-key" "http://localhost:8080/logs?limit=10"
```

Or open the dashboard (`pnpm --filter @bugbusterhq/dashboard dev` → <http://localhost:5173>) with
backend URL `http://localhost:8080` and key `demo-api-key`.

### Tests

```bash
pnpm test:unit                                          # every package, no services needed
pnpm --filter @bugbusterhq/backend test:integration     # real mongod via mongodb-memory-server
pnpm --filter @bugbusterhq/demo-app test:integration    # the full SDK → Agent → backend pipeline
pnpm lint && pnpm typecheck && pnpm format:check
```

CI ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs all of the above on every pull
request. [`examples/demo-app/test/full-pipeline.test.ts`](../examples/demo-app/test/full-pipeline.test.ts)
is the automated version of the walkthrough above; the step-by-step version is in
[`docs/runbook.md`](runbook.md).

## Releasing the npm packages

`@bugbusterhq/types`, `@bugbusterhq/sdk-node` and `@bugbusterhq/agent` are published to npm
**by hand** — nothing publishes automatically on merge.

1. Bump `version` in all three `package.json` files (they move together) and merge to `main`.
2. From an up-to-date `main`, logged in to npm with publish rights on the `@bugbusterhq` scope:

   ```bash
   pnpm install && pnpm -r publish --access public
   ```

   Use **pnpm**, not `npm publish` — only pnpm rewrites the `workspace:^` dependencies between the
   packages into real version ranges. Each package rebuilds itself before publishing.
3. Tag it: `git tag v0.4.1 && git push origin v0.4.1`, then
   `gh release create v0.4.1 --generate-notes`.

The SDK and Agent report their own `package.json` version to the backend, so no other place needs
updating.

**0.3.0:** the SDK groups errors per service, so the fingerprint of every error changes once.
After a service upgrades, its errors start new issues (with the same titles), and the old ones stop
growing. The backend accepts both old and new SDKs. It also follows one request across services
([One request across several services](node-sdk.md#one-request-across-several-services)), and new trace ids
are W3C-style 32-hex ids instead of UUIDs. To upgrade a service with an AI coding agent, use
[`docs/upgrade-to-0.3.md`](upgrade-to-0.3.md).

**0.4.1:** nothing to change when upgrading, and any mix with 0.4.0 works.

- The `release` given to `init()` is now recorded on issues. Before, only a `release` passed with a
  single error was.
- Uses zod 4, which clears the high-severity warning `npm install` showed
  ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)).

**0.4.0:** upgrade every Agent. Agent 0.3.0 loses data when the backend is down long enough for its
circuit breaker to open: it drops new batches and empties the disk spool. 0.4.0 keeps both.

Any mix of old and new SDKs, Agents and backends keeps working, but upgrade the backend first: an
older one ignores host metrics. Also new:

- **Cause links.** Issues know which other service's issue caused them
  ([Which service caused it](node-sdk.md#which-service-caused-it-040)). Links appear once both sides
  of a call run 0.4.0.
- **Grouped request logs**, with `logRequests: { group: true }`: counts and latency per route, and full
  lines only for failed, slow and a few example requests
  ([SDK README](../packages/sdk-node/README.md)).
- **Host metrics.** The Agent reports CPU, memory and disk every minute, on by default.
  `BUGBUSTER_AGENT_METRICS=off` turns it off ([Agent README](../packages/agent/README.md#host-metrics)).
- **Agent protocol 2.** SDKs keep one connection to the Agent, which passes on the backend's sampling
  and suppression.
- **`shutdown()`** waits for a flush that is still sending, and until the Agent has read the last batch.

Synthetic `HandledHttpError`s (a 5xx nothing reported) now have a fixed stack, so each one starts a
new issue once after the upgrade.

## Releasing the Python SDK

Set the version in `sdks/python/src/bugbuster/_version.py`, merge, then push a matching tag:
`git tag python-v0.3.0 && git push origin python-v0.3.0`. The
[publish workflow](../.github/workflows/publish-python.yml) tests it and publishes it to PyPI.

**0.3.0:** the SDK follows requests in FastAPI, Flask and Django once you add its middleware: errors
and logs carry the request's trace, a 5xx nothing reported becomes an issue, and cause links work
between Python and Node services. `log_requests` adds request logs.
