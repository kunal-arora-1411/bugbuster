import { MongoBulkWriteError, type AnyBulkWriteOperation, type Collection, type Db } from "mongodb";
import { METRICS_RETENTION_DAYS, type Gauge, type HostMetrics } from "@bugbusterhq/types";
import { ensureTtlIndex } from "../retention.js";
import { MAX_SERIES_POINTS } from "./routes.js";

/**
 * The `metrics` collection — host metrics from the Agent (packages/types/src/metric.ts). One
 * document per (host, UTC minute): the Agent sends one summary per host per minute, each gauge as
 * min, average and max.
 *
 * Unlike a fold or a route delta, a summary is a complete value, not an increment, so it replaces
 * the document: a batch sent twice writes the same document twice, and nothing is counted double.
 * That makes metrics safe to write before the folds in the processor, in any order.
 *
 * Like `logs` and `routes`, two clocks: `minute` is when the host was measured (its clock, what
 * queries filter on) and `receivedAt` is when this backend wrote the document (our clock, what the
 * TTL expires on). Retention is fixed at METRICS_RETENTION_DAYS, not the org's log retention:
 * these are context for recent errors, and "keep logs forever" should not mean metrics too.
 */
export interface MetricDocument {
  host: string;
  minute: Date;
  windowEnd: Date;
  receivedAt: Date;
  samples: number;
  uptimeSeconds: number;
  cpu: HostMetrics["cpu"];
  memory: HostMetrics["memory"];
  disks: HostMetrics["disks"];
  agent: HostMetrics["agent"];
}

const COLLECTION = "metrics";
const MS_PER_MINUTE = 60_000;
const DUPLICATE_KEY_ERROR_CODE = 11000;
/** A host clock this far ahead of ours is treated as wrong; the summary is filed under our time. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const QUERY_MAX_TIME_MS = 8000;
/** Most hosts `GET /metrics/hosts` lists. */
export const MAX_HOSTS = 500;

function metricsCollection(db: Db): Collection<MetricDocument> {
  return db.collection<MetricDocument>(COLLECTION);
}

/**
 * Index design:
 *  - `(host, minute)` unique: a document's identity, so the ingest upsert finds it in one lookup
 *    and a resent summary replaces itself. It also serves `GET /metrics` (one host over a range)
 *    and, read backwards, the latest document of each host for `GET /metrics/hosts`.
 *  - `receivedAt` TTL: retention, METRICS_RETENTION_DAYS.
 */
export async function ensureMetricsIndexes(db: Db): Promise<void> {
  await metricsCollection(db).createIndex({ host: 1, minute: 1 }, { unique: true });
  await ensureTtlIndex(db, COLLECTION, METRICS_RETENTION_DAYS);
}

/* ------------------------------------------------------------------------------------------ */
/* Ingest                                                                                      */
/* ------------------------------------------------------------------------------------------ */

function minuteOf(windowStart: string, receivedAt: Date): Date {
  let t = Date.parse(windowStart);
  if (t > receivedAt.getTime() + MAX_CLOCK_SKEW_MS) t = receivedAt.getTime();
  return new Date(Math.floor(t / MS_PER_MINUTE) * MS_PER_MINUTE);
}

/** One document per host and minute; within a batch, the later summary of a minute wins. */
export function toMetricDocuments(
  items: readonly HostMetrics[],
  receivedAt: Date,
): MetricDocument[] {
  const byKey = new Map<string, MetricDocument>();
  for (const m of items) {
    const minute = minuteOf(m.windowStart, receivedAt);
    byKey.set(JSON.stringify([m.host, minute.getTime()]), {
      host: m.host,
      minute,
      // Kept within the (corrected) minute: a host clock a day ahead must not give a `lastSeen`
      // of tomorrow, which would list it first and hide that it stopped reporting.
      windowEnd: new Date(
        Math.min(
          Math.max(Date.parse(m.windowEnd), minute.getTime()),
          minute.getTime() + MS_PER_MINUTE,
        ),
      ),
      receivedAt,
      samples: m.samples,
      uptimeSeconds: m.uptimeSeconds,
      cpu: m.cpu,
      memory: m.memory,
      disks: m.disks,
      agent: m.agent,
    });
  }
  return [...byKey.values()];
}

/**
 * Stores a batch of (already validated) summaries in one unordered bulk write. Two concurrent
 * first writes of the same minute (a resent batch racing the original) are settled by the unique
 * index: the loser's operations are run once more, as plain updates of the document that now
 * exists.
 */
export async function applyHostMetrics(
  db: Db,
  items: readonly HostMetrics[],
  receivedAt = new Date(),
): Promise<number> {
  const docs = toMetricDocuments(items, receivedAt);
  if (docs.length === 0) return 0;
  const ops: AnyBulkWriteOperation<MetricDocument>[] = docs.map((doc) => {
    // Replaced whole, so a field the newer summary leaves out (swap) does not linger.
    const { host, minute, ...rest } = doc;
    return {
      replaceOne: {
        filter: { host, minute },
        replacement: { host, minute, ...rest },
        upsert: true,
      },
    };
  });
  try {
    await metricsCollection(db).bulkWrite(ops, { ordered: false });
  } catch (err) {
    if (!(err instanceof MongoBulkWriteError)) throw err;
    const raw = err.writeErrors;
    const errors = Array.isArray(raw) ? raw : raw ? [raw] : [];
    if (errors.length === 0 || !errors.every((e) => e.code === DUPLICATE_KEY_ERROR_CODE)) throw err;
    await metricsCollection(db).bulkWrite(
      errors.map((e) => ops[e.index]!),
      { ordered: false },
    );
  }
  return docs.length;
}

/* ------------------------------------------------------------------------------------------ */
/* Querying                                                                                    */
/* ------------------------------------------------------------------------------------------ */

/** One step of a host's series: every summary in it combined. Null groups where it had none. */
export interface MetricPoint {
  /** Start of the step. */
  t: string;
  /** Samples the step was made from; 0 when the host did not report in it. */
  samples: number;
  uptimeSeconds: number | null;
  cpu: HostMetrics["cpu"] | null;
  memory: HostMetrics["memory"] | null;
  disks: HostMetrics["disks"];
  agent: HostMetrics["agent"] | null;
}

export interface HostSummary {
  host: string;
  /** End of the host's latest reported minute. */
  lastSeen: string;
  latest: MetricPoint;
}

export interface HostsPage {
  hosts: HostSummary[];
  /** True when more than MAX_HOSTS hosts reported; the ones heard from longest ago were left out. */
  truncated: boolean;
}

function pointOf(doc: MetricDocument): MetricPoint {
  return {
    t: doc.minute.toISOString(),
    samples: doc.samples,
    uptimeSeconds: doc.uptimeSeconds,
    cpu: doc.cpu,
    memory: doc.memory,
    disks: doc.disks ?? [],
    agent: doc.agent,
  };
}

/** Every host that reported within retention, with its latest minute, most recently heard first. */
export async function listHosts(db: Db): Promise<HostsPage> {
  const rows = await metricsCollection(db)
    .aggregate<{ latest: MetricDocument }>(
      [
        // Backwards along the (host, minute) index: each host's newest minute comes first.
        { $sort: { host: -1, minute: -1 } },
        { $group: { _id: "$host", latest: { $first: "$$ROOT" } } },
        { $sort: { "latest.windowEnd": -1, _id: 1 } },
        { $limit: MAX_HOSTS + 1 },
      ],
      { maxTimeMS: QUERY_MAX_TIME_MS, allowDiskUse: true },
    )
    .toArray();
  return {
    truncated: rows.length > MAX_HOSTS,
    hosts: rows.slice(0, MAX_HOSTS).map(({ latest }) => ({
      host: latest.host,
      lastSeen: latest.windowEnd.toISOString(),
      latest: pointOf(latest),
    })),
  };
}

export interface MetricSeriesQuery {
  host: string;
  /** Rounded down to its minute. */
  from?: Date;
  to?: Date;
}

export interface MetricSeries {
  host: string;
  stepSeconds: number;
  points: MetricPoint[];
}

/** Adds gauges: lowest min, highest max, and the average weighted by each one's samples. */
class GaugeMerge {
  private min = Infinity;
  private max = -Infinity;
  private weighted = 0;
  private weight = 0;

  add(g: Gauge, samples: number): void {
    this.min = Math.min(this.min, g.min);
    this.max = Math.max(this.max, g.max);
    this.weighted += g.avg * samples;
    this.weight += samples;
  }

  result(): Gauge {
    const round = (v: number) => Math.round(v * 100) / 100;
    if (this.weight === 0) return { min: 0, avg: 0, max: 0 };
    return { min: round(this.min), avg: round(this.weighted / this.weight), max: round(this.max) };
  }
}

/** Combines the minutes of one step into one point. `docs` is in time order. */
export function mergeStep(t: string, docs: readonly MetricDocument[]): MetricPoint {
  const last = docs[docs.length - 1];
  if (!last) {
    return { t, samples: 0, uptimeSeconds: null, cpu: null, memory: null, disks: [], agent: null };
  }
  const gauges = new Map<string, GaugeMerge>();
  const add = (key: string, g: Gauge | undefined, n: number) => {
    if (!g) return;
    let m = gauges.get(key);
    if (!m) gauges.set(key, (m = new GaugeMerge()));
    m.add(g, n);
  };
  const diskTotals = new Map<string, number>();
  let samples = 0;
  let dropped = 0;
  for (const d of docs) {
    const n = d.samples;
    samples += n;
    dropped += d.agent.droppedItems;
    add("cpu", d.cpu.usagePct, n);
    add("load1", d.cpu.load1, n);
    add("load5", d.cpu.load5, n);
    add("load15", d.cpu.load15, n);
    add("available", d.memory.availableBytes, n);
    add("swap", d.memory.swapUsedBytes, n);
    add("queued", d.agent.queuedItems, n);
    add("spool", d.agent.spoolBytes, n);
    for (const disk of d.disks ?? []) {
      add(`disk:${disk.path}`, disk.freeBytes, n);
      diskTotals.set(disk.path, disk.totalBytes);
    }
  }
  const r = (key: string) => gauges.get(key)!.result();
  return {
    t,
    samples,
    uptimeSeconds: last.uptimeSeconds,
    cpu: {
      cores: last.cpu.cores,
      usagePct: r("cpu"),
      load1: r("load1"),
      load5: r("load5"),
      load15: r("load15"),
    },
    memory: {
      totalBytes: last.memory.totalBytes,
      availableBytes: r("available"),
      ...(gauges.has("swap") ? { swapUsedBytes: r("swap") } : {}),
    },
    disks: [...diskTotals].map(([path, totalBytes]) => ({
      path,
      totalBytes,
      freeBytes: r(`disk:${path}`),
    })),
    agent: { queuedItems: r("queued"), spoolBytes: r("spool"), droppedItems: dropped },
  };
}

function floorToMinute(d: Date): Date {
  return new Date(Math.floor(d.getTime() / MS_PER_MINUTE) * MS_PER_MINUTE);
}

/**
 * One host over time. The step is a whole number of minutes chosen so the range fits in
 * MAX_SERIES_POINTS (as `GET /routes/series`), and every step is present: a step the host did not
 * report in has `samples: 0` and nulls, so a silent host shows as a gap, not a straight line.
 * Reads one host's minute documents through the unique index; 7 days is about 10,000 of them.
 */
export async function queryMetricSeries(db: Db, query: MetricSeriesQuery): Promise<MetricSeries> {
  const filter: Record<string, unknown> = { host: query.host };
  if (query.from || query.to) {
    filter.minute = {
      ...(query.from ? { $gte: floorToMinute(query.from) } : {}),
      ...(query.to ? { $lte: query.to } : {}),
    };
  }
  const docs = await metricsCollection(db)
    .find(filter, { projection: { _id: 0, receivedAt: 0 } })
    .sort({ minute: 1 })
    .maxTimeMS(QUERY_MAX_TIME_MS)
    .toArray();

  const first = docs[0];
  const lastDoc = docs[docs.length - 1];
  if (!first || !lastDoc) return { host: query.host, stepSeconds: 60, points: [] };

  const start = floorToMinute(query.from ?? first.minute).getTime();
  const end = floorToMinute(query.to ?? lastDoc.minute).getTime();
  const minutes = Math.floor((end - start) / MS_PER_MINUTE) + 1;
  const stepMinutes = Math.max(1, Math.ceil(minutes / MAX_SERIES_POINTS));
  const stepMs = stepMinutes * MS_PER_MINUTE;
  const count = Math.ceil(minutes / stepMinutes);

  const steps: MetricDocument[][] = Array.from({ length: count }, () => []);
  for (const doc of docs) steps[Math.floor((doc.minute.getTime() - start) / stepMs)]?.push(doc);

  return {
    host: query.host,
    stepSeconds: stepMinutes * 60,
    points: steps.map((s, i) => mergeStep(new Date(start + i * stepMs).toISOString(), s)),
  };
}
