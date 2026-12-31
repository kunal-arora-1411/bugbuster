# Self-hosting the backend

Run the backend yourself: a Node service plus MongoDB. To just look around first, use the
[quickstart](../README.md#quickstart).

**`https://bugbuster.example.com`** stands for wherever *you* deploy the backend.

You need **Node.js ≥ 22.15** (the backend uses Node's built-in zstd) and a **MongoDB**: a free
[MongoDB Atlas](https://www.mongodb.com/cloud/atlas) cluster, your own server, or
`docker compose -f infra/docker-compose.yml up -d` for a local one.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `BUGBUSTER_CONTROL_DB_URI` | — | MongoDB connection string. Holds `bugbuster_control` (orgs + API keys) and one `bugbuster_org_*` database per org. The Vercel entry point also accepts `MONGODB_URI` (what Vercel's MongoDB integration sets). |
| `PORT` | `8080` | HTTP port (ignored on Vercel). |
| `BUGBUSTER_LOG_RETENTION_DAYS` | `1` | Default days to keep log lines in MongoDB (TTL index on receive time). `0` = keep forever. Blank = default. Each org can override it; see [Storage](#storage). |
| `BUGBUSTER_ADMIN_TOKEN` | unset | Enables `POST /admin/orgs` (create organizations and API keys over HTTP). At least 32 characters: generate one with `openssl rand -hex 32`. **Unset = the admin route doesn't exist (404).** |
| `BUGBUSTER_BREVO_API_KEY` | unset | Turns on [email alerts](#email-alerts), sent through your Brevo account. Unset = no email is ever sent. |
| `BUGBUSTER_ALERTS_FROM` | — | The sender address, verified in Brevo. Required with the Brevo key. |
| `BUGBUSTER_ALERTS_FROM_NAME` | `BugBuster` | The sender name. |
| `BUGBUSTER_DASHBOARD_URL` | unset | Where your dashboard is served, e.g. `https://dashboard.example.com`. Each alert then links straight to its issue. |
| `BUGBUSTER_ALERTS_MAX_PER_HOUR` | `10` | Most alert emails one organization gets per hour. New errors past that wait and go out together. |
| `BUGBUSTER_CRON_SECRET` | unset | At least 16 characters. Enables `/internal/alerts/run` and `/internal/logs/archive` for a scheduler. On Vercel you can set `CRON_SECRET` instead, which Vercel Cron sends by itself. |
| `BUGBUSTER_LOG_ARCHIVE_S3_BUCKET` | unset | Turns on [archiving logs to S3](#archiving-logs-to-s3) before they are deleted. |
| `BUGBUSTER_LOG_ARCHIVE_S3_REGION` | — | The bucket's region (`auto` for Cloudflare R2). Required with the bucket. |
| `BUGBUSTER_LOG_ARCHIVE_S3_PREFIX` | empty | Prepended to every object key, e.g. `bugbuster/`. |
| `BUGBUSTER_LOG_ARCHIVE_S3_ACCESS_KEY_ID`, `BUGBUSTER_LOG_ARCHIVE_S3_SECRET_ACCESS_KEY` | unset | The keys to write with. Unset = the AWS SDK's default credentials. Own names because Vercel reserves `AWS_ACCESS_KEY_ID`. |
| `BUGBUSTER_LOG_ARCHIVE_S3_ENDPOINT`, `BUGBUSTER_LOG_ARCHIVE_S3_FORCE_PATH_STYLE` | unset | For S3-compatible stores (R2, MinIO, Backblaze B2). |
| `BUGBUSTER_LOG_ARCHIVE_GRACE_DAYS` | `2` | With archiving on, how long past the retention MongoDB deletes a line the archiver never got to. |

A mistake in the alert settings (a missing or invalid sender, say) turns alerts off and logs why;
it never stops the backend. A mistake in the archive settings does stop it: archiving silently off
would mean logs deleted without being archived.

Keep the MongoDB URI, the admin token and the Brevo key in your platform's secret settings, never
in the repo. On
Atlas, allowlist the backend's egress IPs (on Vercel that usually means `0.0.0.0/0` plus a strong
database password).

## With Docker

The [`Dockerfile`](../Dockerfile) at the repo's root builds the backend. It runs as a non-root user
and needs only a MongoDB to connect to:

```bash
docker build -t bugbuster-backend .
docker run -d --restart unless-stopped -p 127.0.0.1:8080:8080 \
  -e BUGBUSTER_CONTROL_DB_URI="mongodb+srv://..." -e BUGBUSTER_ADMIN_TOKEN="..." bugbuster-backend
```

As with any Node host, put it behind TLS. The root [`docker-compose.yml`](../docker-compose.yml) is
the quickstart, with a public API key: don't expose it.

## Option A — any Node host

```bash
pnpm install && pnpm build
cd packages/backend
BUGBUSTER_CONTROL_DB_URI="mongodb+srv://..." BUGBUSTER_ADMIN_TOKEN="..." PORT=8080 pnpm start
```

Run it under a process manager (systemd, PM2, a container) and put it behind TLS: a reverse proxy
or your platform's load balancer. Agents and SDKs should only ever reach it over HTTPS.

## Option B — Vercel

The backend's Vercel entry point is [`packages/backend/app.ts`](../packages/backend/app.ts), with
[`packages/backend/vercel.json`](../packages/backend/vercel.json) building the shared types first.
Point a Vercel project's root directory at `packages/backend`, set the env vars above, and deploy.

Connect the Vercel project to your Git repository so `main` deploys automatically; otherwise run
`vercel deploy --prod` after merging backend changes.

## Check that it's up

```bash
API=https://bugbuster.example.com
curl $API/issues                                   # {"error":"missing bearer token"}
curl -o /dev/null -w '%{http_code}\n' $API/logs     # 401 (a 404 means a build older than logs)
```

Then open `$API/docs` for the interactive API reference (Swagger UI).

## Managing organizations: the admin page

Every application reports into an **organization**, and each organization's data lives in its own
MongoDB database (`bugbuster_org_<orgId>`), chosen from its API key before any query runs. Create
one per team or customer.

With `BUGBUSTER_ADMIN_TOKEN` set, the backend serves an admin page at **`/admin`**
(`https://bugbuster.example.com/admin`). Sign in with the admin token; it is kept only for that
browser tab. From there you can:

- **Create organizations.** Their first API key is shown once, with a copy button.
- **Give each service or person its own key**, and **revoke** one without affecting the others.
  The list shows when each key was last used, so you can tell which are still needed.
- **Disable an organization**, which refuses all of its keys for both sending and reading, with
  `403 organization is disabled`. Its data is kept, and enabling it again restores access.
- **Rename** an organization or change its **log retention**.
- See what each organization **stores**, and delete leftover example events (see [Storage](#storage)).
- Read the **activity** history of every change made through admin.

Revoking a key or disabling an organization takes effect at once on the instance that handled it,
and **within a minute on every other backend instance**, which is how long a key stays cached.

**API keys are shown only once.** Only a hash is stored, so copy each new key straight away and
hand it over through a secure channel. If one is lost, create another and revoke the old one.
`orgId` is permanent: lowercase letters, digits, `-` and `_`, up to 40 characters.

Everything the page does is also an API call, documented in `/docs`:

```bash
curl -X POST https://bugbuster.example.com/admin/orgs \
  -H "Authorization: Bearer $BUGBUSTER_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"orgId": "acme", "name": "Acme Corp", "keyName": "checkout-api production"}'
```

```json
{ "orgId": "acme", "name": "Acme Corp", "dbName": "bugbuster_org_acme", "keyId": "key_…", "apiKey": "bb_…" }
```

**Or with the CLI**, from a checkout with access to the database (no admin token needed):

```bash
pnpm install && pnpm build
cd packages/backend
BUGBUSTER_CONTROL_DB_URI="mongodb+srv://..." \
  pnpm create-org <orgId> "<Org name>" bugbuster_org_<orgId> "$(openssl rand -hex 24)"
```

**Upgrading from a backend without named keys:** nothing to do. On startup, each organization's
existing key is copied in as "Original key" and keeps working, including on instances still running
the old version during a rolling deploy.

## Email alerts

Each organization can get an email when its services report an error BugBuster hasn't seen before,
or when an error it already knows about suddenly happens far more often than usual.
Emails go out through **your Brevo account**, from an address you verify there; you choose who gets
them, per organization, on the admin page.

**Set up Brevo (once):**

1. Create a [Brevo](https://www.brevo.com) account.
2. Under **Senders, domains & dedicated IPs**, add the sender address alerts should come from and
   verify it. Prefer an address on a domain you own (`alerts@yourdomain.com`), and authenticate the
   domain there (Brevo gives you the DNS records). Mail "from" a `@gmail.com` address sent through
   Brevo tends to land in spam.
3. Under **SMTP & API → API keys**, create an API key.
4. Set `BUGBUSTER_BREVO_API_KEY`, `BUGBUSTER_ALERTS_FROM` and, so emails link to the issue,
   `BUGBUSTER_DASHBOARD_URL` on the backend, then restart or redeploy it.

Brevo's free plan sends up to about 300 emails a day across your whole account. That is plenty for
alerts (see the limits below), but every organization's alerts share it.

**Turn alerts on for an organization:** open `/admin`, select the organization, and fill in
**Email alerts**: tick *Send email alerts*, add recipients (up to 20; each gets their own copy),
optionally limit it to some services or environments (most teams use `production`), **Save alerts**,
then **Send test email** to check delivery.

**What sends an email, and what doesn't:**

- A **new issue**: an error BugBuster has never seen in that organization. New errors that arrive
  together share one email, which lists up to ten of them.
- An existing issue appearing in an environment or service it hadn't been seen in before. So with
  alerts limited to `production`, an error first seen in staging alerts when it reaches production.
- A **spike**: an existing issue with at least 20 events in one clock hour and at least 5 times its
  average per hour over the 24 hours before (an error that was quiet and comes back counts too).
  An issue needs a day of counts behind it first, and alerts for a spike at most once every 6
  hours. On by default; untick *Also alert when a known error spikes* to turn it off.
- Not the same error happening again at its usual rate, and not issues from before alerts were
  switched on.
- Not an error whose fingerprint changed only because a service upgraded its SDK (0.3 added the
  service to fingerprints): an older issue with the same error, service and code location counts as
  the same error.
- At most `BUGBUSTER_ALERTS_MAX_PER_HOUR` emails per organization per hour (default 10). Past that,
  new errors wait and go out together in the next email the hour allows.

**When emails go out:** right after the ingest request that brought the new error. Ones that had to
wait (the hourly cap, a failed send) go out on the next new error, or when a scheduler calls
`/internal/alerts/run`:

- A long-running Node backend also does this itself every minute.
- On Vercel, `vercel.json` already has a Vercel Cron job that calls it once a day; set `CRON_SECRET`
  in the project for it to work. For more often than daily, call it from any scheduler, for example
  every 5 minutes from cron-job.org or a GitHub Actions schedule:

  ```bash
  curl -fsS https://bugbuster.example.com/internal/alerts/run -H "Authorization: Bearer $BUGBUSTER_CRON_SECRET"
  ```

The admin page shows each organization's last alert, how many went out in the last hour, and why the
last attempt failed, if it did (Brevo's reason, such as an unverified sender).

## Storage

Everything lives in MongoDB, and what grows is bounded:

- **Logs** are deleted after the retention period (1 day unless configured), or first archived to
  S3 if you [turn that on](#archiving-logs-to-s3). Each org can have its
  own: create it with `"logRetentionDays": 30`, or change it later. The change applies to that org's
  data immediately; `null` returns it to the backend default and `0` keeps its logs forever.

  ```bash
  curl -X PATCH https://bugbuster.example.com/admin/orgs/acme \
    -H "Authorization: Bearer $BUGBUSTER_ADMIN_TOKEN" -H "Content-Type: application/json" \
    -d '{"logRetentionDays": 30}'
  ```

- **Issues** are one document per kind of error, however often it happens, and each keeps at most
  six example events. Examples past that are not stored.
- **New logs collections are compressed with zstd**, which stores repetitive log text in several
  times less disk than MongoDB's default. A collection's compressor is fixed when it is created, so
  orgs whose logs collection already existed keep the old one; the storage report shows which.

**See what each org costs** before changing anything:

```bash
curl https://bugbuster.example.com/admin/storage -H "Authorization: Bearer $BUGBUSTER_ADMIN_TOKEN"
```

It lists, largest org first: documents, data size, size on disk and index size for logs, issues and
example events; the compressor in use; log lines received per day for the last 7 days with their
estimated size; and how many stored example events no issue uses (`?orgId=acme` for one org).

## Archiving logs to S3

Set `BUGBUSTER_LOG_ARCHIVE_S3_BUCKET` and `BUGBUSTER_LOG_ARCHIVE_S3_REGION` (and the keys) to keep
logs past the retention, in S3 instead of MongoDB. Each org's lines are then archived an hour at a
time, once the whole hour is past its retention: uploaded as one gzipped NDJSON object, one line per
log line,

```
<prefix><orgId>/logs/2026/12/06/2026-12-06T13.ndjson.gz
```

and deleted from MongoDB only after the upload has completed. An hour is always uploaded whole, so
a run that stops halfway is repaired by the next. MongoDB's TTL index stays as a backstop
`BUGBUSTER_LOG_ARCHIVE_GRACE_DAYS` (2) days later: if archiving fails, lines wait for it that long,
and then are deleted anyway so the database cannot fill up.

The archive runs from `/internal/logs/archive` (needs `BUGBUSTER_CRON_SECRET` or `CRON_SECRET`):
`vercel.json` calls it once a day, and a long-running backend runs it hourly by itself. Each call
stops starting new hours after about 200 seconds; `done: false` in its answer means lines are left
for the next. To clear a large backlog, run it from your machine, with no time limit, against the
same database and bucket:

```bash
pnpm --filter @bugbusterhq/backend build
BUGBUSTER_CONTROL_DB_URI=... BUGBUSTER_LOG_ARCHIVE_S3_BUCKET=... BUGBUSTER_LOG_ARCHIVE_S3_REGION=... \
  BUGBUSTER_LOG_ARCHIVE_S3_ACCESS_KEY_ID=... BUGBUSTER_LOG_ARCHIVE_S3_SECRET_ACCESS_KEY=... \
  pnpm --filter @bugbusterhq/backend archive-logs          # --dry-run only counts
```

**Cloudflare R2** works the same way. Create an R2 API token with *Object Read & Write* on the
bucket, and set:

| Env var | Value |
|---|---|
| `BUGBUSTER_LOG_ARCHIVE_S3_BUCKET` | The R2 bucket's name. |
| `BUGBUSTER_LOG_ARCHIVE_S3_REGION` | `auto` |
| `BUGBUSTER_LOG_ARCHIVE_S3_ENDPOINT` | `https://<account-id>.r2.cloudflarestorage.com` |
| `BUGBUSTER_LOG_ARCHIVE_S3_ACCESS_KEY_ID`, `..._SECRET_ACCESS_KEY` | The token's S3 access key id and secret. |

It never changes indexes, so it is safe next to a running backend. **Turning archiving on for a
database that already holds old logs:** run this first, then deploy. The deploy sets the backstop
TTL, which deletes lines older than the retention plus the grace days straight away, archived or
not.

Deleting documents does not shrink MongoDB's files on disk: the space is reused for new data. To
hand it back, run `db.runCommand({ compact: "logs" })` on each org database (not available on
Atlas's free and shared tiers, which count the data itself rather than the files).

**After upgrading from a backend older than this release**, remove the example events earlier
versions stored but never showed. It only deletes events no issue references, is safe to re-run,
and `--dry-run` just counts:

```bash
cd packages/backend
BUGBUSTER_CONTROL_DB_URI="mongodb+srv://..." pnpm cleanup-events --dry-run
BUGBUSTER_CONTROL_DB_URI="mongodb+srv://..." pnpm cleanup-events
```
