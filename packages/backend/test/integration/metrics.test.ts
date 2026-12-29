import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { encodeEnvelope, type EnvelopeItem, type HostMetrics } from "@bugbusterhq/types";
import { ControlDb } from "../../src/db/control.js";
import { buildServer } from "../../src/build-server.js";
import { TenantDbResolver } from "../../src/db/tenant.js";
import { orgStorageReport } from "../../src/db/storage-report.js";
import type { HostsPage, MetricSeries } from "../../src/db/collections/metrics.js";
import { _resetOrgCacheForTests } from "../../src/ingest/edge.js";

let mongo: MongoMemoryServer;
let controlDb: ControlDb;
let app: FastifyInstance;

const ORG_A = {
  orgId: "org_ma",
  name: "Acme",
  dbName: "bugbuster_org_metrics_a",
  apiKey: "key-ma",
};
const ORG_B = {
  orgId: "org_mb",
  name: "Beta",
  dbName: "bugbuster_org_metrics_b",
  apiKey: "key-mb",
};

const MINUTE = 60_000;
/** The start of the minute `ago` minutes before the current one. */
const minuteAgo = (ago: number) => Math.floor(Date.now() / MINUTE) * MINUTE - ago * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();
const g = (min: number, avg: number, max: number) => ({ min, avg, max });

function summary(host: string, start: number, over: Partial<HostMetrics> = {}): HostMetrics {
  return {
    host,
    windowStart: iso(start),
    windowEnd: iso(start + MINUTE),
    samples: 4,
    uptimeSeconds: 3600,
    cpu: {
      cores: 4,
      usagePct: g(10, 20, 30),
      load1: g(1, 1, 1),
      load5: g(1, 1, 1),
      load15: g(1, 1, 1),
    },
    memory: { totalBytes: 8e9, availableBytes: g(2e9, 3e9, 4e9), swapUsedBytes: g(0, 0, 0) },
    disks: [{ path: "/", totalBytes: 100e9, freeBytes: g(40e9, 40e9, 40e9) }],
    agent: { queuedItems: g(0, 1, 2), spoolBytes: g(0, 0, 0), droppedItems: 0 },
    ...over,
  };
}

const metricItem = (payload: unknown): EnvelopeItem =>
  ({ type: "metric", priority: 0, payload }) as EnvelopeItem;

async function ingest(apiKey: string, items: EnvelopeItem[]) {
  return app.inject({
    method: "POST",
    url: "/ingest",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/x-ndjson" },
    payload: encodeEnvelope({ sentAt: iso(Date.now()), sdkVersion: "0.3.0", items }),
  });
}

async function get<T>(apiKey: string, url: string) {
  const res = await app.inject({
    method: "GET",
    url,
    headers: { authorization: `Bearer ${apiKey}` },
  });
  return { status: res.statusCode, body: res.json() as T & { error?: string } };
}

const metricsColl = (dbName: string) => controlDb.getClient().db(dbName).collection("metrics");

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  controlDb = new ControlDb(mongo.getUri());
  await controlDb.connect();
  await controlDb.createOrg(ORG_A);
  await controlDb.createOrg(ORG_B);
  app = buildServer(
    {
      port: 0,
      controlDbUri: mongo.getUri(),
      ingestMaxBodyBytes: 4 * 1024 * 1024,
      logRetentionDays: 1,
    },
    controlDb,
  );
  await app.ready();
});

beforeEach(async () => {
  _resetOrgCacheForTests();
  for (const org of [ORG_A, ORG_B]) {
    await metricsColl(org.dbName).deleteMany({});
    await controlDb.getClient().db(org.dbName).collection("issues").deleteMany({});
  }
});

afterAll(async () => {
  await app.close();
  await controlDb.close();
  await mongo.stop();
});

describe("metric items on POST /ingest", () => {
  it("stores one document per host per minute; a resent batch replaces it, never doubles it", async () => {
    const items = [
      metricItem(summary("web-1", minuteAgo(2))),
      metricItem(summary("web-1", minuteAgo(1))),
    ];
    expect((await ingest(ORG_A.apiKey, items)).statusCode).toBe(202);
    expect((await ingest(ORG_A.apiKey, items)).statusCode).toBe(202); // the Agent retried
    const docs = await metricsColl(ORG_A.dbName).find().sort({ minute: 1 }).toArray();
    expect(docs).toHaveLength(2);
    expect(docs.map((d) => (d.minute as Date).getTime())).toEqual([minuteAgo(2), minuteAgo(1)]);
    expect(docs[0]!.cpu.usagePct).toEqual(g(10, 20, 30));

    // ...and counted in the org's storage report, like every other collection.
    const db = controlDb.getClient().db(ORG_A.dbName);
    const report = await orgStorageReport(db, ORG_A, 1);
    expect(report.collections.metrics.documents).toBe(2);
    expect(report.collections.metrics.storageBytes).toBeGreaterThan(0);
  });

  it("skips an invalid item without failing the batch, and still applies the errors in it", async () => {
    const res = await ingest(ORG_A.apiKey, [
      metricItem({ ...summary("web-1", minuteAgo(1)), host: "" }),
      metricItem({ host: "web-2" }),
      metricItem(summary("web-3", minuteAgo(1))),
      {
        type: "fold",
        priority: 9,
        payload: {
          fingerprint: "fp_metrics_1",
          windowStart: iso(minuteAgo(1)),
          windowEnd: iso(Date.now()),
          count: 2,
          userIds: [],
          endpointCounts: {},
          durationSamplesMs: [],
          exemplars: [],
        },
      },
    ]);
    expect(res.statusCode).toBe(202);
    expect(await metricsColl(ORG_A.dbName).distinct("host")).toEqual(["web-3"]);
    const issue = await controlDb.getClient().db(ORG_A.dbName).collection("issues").findOne();
    expect(issue?.count).toBe(2);
  });

  it("files a summary from a host clock far in the future under the server's minute", async () => {
    await ingest(ORG_A.apiKey, [metricItem(summary("web-1", Date.now() + 86_400_000))]); // a day ahead
    const doc = await metricsColl(ORG_A.dbName).findOne();
    expect((doc!.minute as Date).getTime()).toBeLessThanOrEqual(Date.now());
    // ...and so is when it was last seen: not tomorrow.
    const { body } = await get<HostsPage>(ORG_A.apiKey, "/metrics/hosts");
    expect(Date.parse(body.hosts[0]!.lastSeen)).toBeLessThanOrEqual(Date.now() + MINUTE);
  });

  it("keeps each organization's hosts to itself", async () => {
    await ingest(ORG_A.apiKey, [metricItem(summary("web-a", minuteAgo(1)))]);
    const b = await get<HostsPage>(ORG_B.apiKey, "/metrics/hosts");
    expect(b.body.hosts).toEqual([]);
    const series = await get<MetricSeries>(ORG_B.apiKey, "/metrics?host=web-a");
    expect(series.body.points).toEqual([]);
  });
});

describe("GET /metrics/hosts", () => {
  it("lists every host with its latest minute, most recently heard from first", async () => {
    await ingest(ORG_A.apiKey, [
      metricItem(summary("db-1", minuteAgo(10))),
      metricItem(summary("web-1", minuteAgo(3), { uptimeSeconds: 100 })),
      metricItem(summary("web-1", minuteAgo(2), { uptimeSeconds: 160 })),
    ]);
    const { status, body } = await get<HostsPage>(ORG_A.apiKey, "/metrics/hosts");
    expect(status).toBe(200);
    expect(body.truncated).toBe(false);
    expect(body.hosts.map((h) => [h.host, h.lastSeen])).toEqual([
      ["web-1", iso(minuteAgo(2) + MINUTE)],
      ["db-1", iso(minuteAgo(10) + MINUTE)],
    ]);
    expect(body.hosts[0]!.latest).toMatchObject({
      t: iso(minuteAgo(2)),
      samples: 4,
      uptimeSeconds: 160,
    });
  });

  it("needs an API key", async () => {
    const res = await app.inject({ method: "GET", url: "/metrics/hosts" });
    expect(res.statusCode).toBe(401);
  });
});

describe("GET /metrics", () => {
  it("returns every minute in the range, with a gap where the host was silent", async () => {
    await ingest(ORG_A.apiKey, [
      metricItem(
        summary("web-1", minuteAgo(4), { cpu: { ...summary("", 0).cpu, usagePct: g(5, 10, 15) } }),
      ),
      metricItem(
        summary("web-1", minuteAgo(2), { cpu: { ...summary("", 0).cpu, usagePct: g(50, 60, 99) } }),
      ),
      metricItem(summary("web-2", minuteAgo(3))),
    ]);
    const qs = `host=web-1&from=${iso(minuteAgo(4))}&to=${iso(minuteAgo(2))}`;
    const { status, body } = await get<MetricSeries>(ORG_A.apiKey, `/metrics?${qs}`);
    expect(status).toBe(200);
    expect(body.host).toBe("web-1");
    expect(body.stepSeconds).toBe(60);
    expect(body.points.map((p) => [p.samples, p.cpu?.usagePct.max ?? null])).toEqual([
      [4, 15],
      [0, null],
      [4, 99],
    ]);
    expect(body.points[1]).toEqual({
      t: iso(minuteAgo(3)),
      samples: 0,
      uptimeSeconds: null,
      cpu: null,
      memory: null,
      disks: [],
      agent: null,
    });
  });

  it("combines minutes into wider steps over a long range: lowest min, highest max, weighted average", async () => {
    const start = minuteAgo(400);
    const items = Array.from({ length: 4 }, (_, i) =>
      metricItem(
        summary("web-1", start + i * MINUTE, {
          samples: i === 0 ? 1 : 3,
          cpu: { ...summary("", 0).cpu, usagePct: i === 0 ? g(0, 100, 100) : g(0, 0, 2) },
          agent: { queuedItems: g(0, 0, 0), spoolBytes: g(0, 0, 0), droppedItems: 2 },
        }),
      ),
    );
    await ingest(ORG_A.apiKey, items);
    const qs = `host=web-1&from=${iso(start)}&to=${iso(start + 239 * MINUTE)}`;
    const { body } = await get<MetricSeries>(ORG_A.apiKey, `/metrics?${qs}`);
    expect(body.stepSeconds).toBe(120); // 240 minutes in at most 120 points
    expect(body.points).toHaveLength(120);
    const [first, second] = body.points;
    // minutes 0 and 1 in the first step: (100 * 1 + 0 * 3) / 4 samples
    expect(first!.cpu!.usagePct).toEqual({ min: 0, avg: 25, max: 100 });
    expect(first!.samples).toBe(4);
    expect(first!.agent!.droppedItems).toBe(4);
    expect(second!.cpu!.usagePct).toEqual({ min: 0, avg: 0, max: 2 });
  });

  it("answers 400 without a host or with a bad range", async () => {
    expect((await get(ORG_A.apiKey, "/metrics")).status).toBe(400);
    expect((await get(ORG_A.apiKey, "/metrics")).body.error).toBe("host is required");
    expect((await get(ORG_A.apiKey, "/metrics?host=a&from=nope")).status).toBe(400);
    const backwards = `/metrics?host=a&from=${iso(Date.now())}&to=${iso(Date.now() - MINUTE)}`;
    expect((await get(ORG_A.apiKey, backwards)).status).toBe(400);
  });
});

describe("metrics retention", () => {
  it("expires after 7 days whatever the org's log retention, including keep-forever", async () => {
    const ttl = async (dbName: string) =>
      (await metricsColl(dbName).listIndexes().toArray()).find((i) => i.name === "receivedAt_ttl")
        ?.expireAfterSeconds as number | undefined;
    const tenants = new TenantDbResolver(controlDb.getClient(), { logRetentionDays: 1 });
    await tenants.forOrgDb("bugbuster_org_metrics_ttl", { logRetentionDays: 0 });
    expect(await ttl("bugbuster_org_metrics_ttl")).toBe(7 * 86400);
    await tenants.applyLogRetention("bugbuster_org_metrics_ttl", { logRetentionDays: 30 });
    expect(await ttl("bugbuster_org_metrics_ttl")).toBe(7 * 86400);
  });
});
