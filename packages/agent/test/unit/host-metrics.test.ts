import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostMetricsSchema } from "@bugbusterhq/types";
import {
  HostMetricsCollector,
  parseMeminfo,
  readHost,
  type HostReading,
} from "../../src/host-metrics.js";
import { DiskSpool } from "../../src/spool.js";
import { metricsConfigFromEnv } from "../../src/index.js";

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-29T10:00:00.000Z");

/** A fake machine: each reading's values are whatever the test sets before sampling. */
function fakeHost() {
  const state = {
    busy: 0,
    idle: 0,
    load: [0.5, 0.4, 0.3] as [number, number, number],
    available: 4e9,
    swap: 0 as number | undefined,
    free: 50e9,
    uptime: 1000,
  };
  const read = async (): Promise<HostReading> => ({
    cpuTimes: { idle: state.idle, total: state.idle + state.busy },
    cores: 4,
    load: state.load,
    memory: {
      totalBytes: 8e9,
      availableBytes: state.available,
      ...(state.swap === undefined ? {} : { swapUsedBytes: state.swap }),
    },
    disks: [{ path: "/", totalBytes: 100e9, freeBytes: state.free }],
    uptimeSeconds: state.uptime,
  });
  /** Advances the CPU counters as if the machine was `pct`% busy for a while. */
  const spend = (pct: number) => {
    state.busy += pct;
    state.idle += 100 - pct;
  };
  return { state, read, spend };
}

function collector(extra: Partial<ConstructorParameters<typeof HostMetricsCollector>[0]> = {}) {
  const host = fakeHost();
  let now = T0;
  const c = new HostMetricsCollector({
    host: "web-1",
    diskPaths: ["/"],
    read: host.read,
    now: () => now,
    ...extra,
  });
  return { c, host, at: (ms: number) => (now = ms) };
}

describe("HostMetricsCollector", () => {
  it("sends one summary per wall-clock minute with min, avg and max of each gauge", async () => {
    const { c, host, at } = collector();
    at(T0 + 1_000);
    await c.sample(); // baseline for CPU
    for (const [i, pct, available] of [
      [1, 10, 3e9],
      [2, 90, 1e9],
      [3, 20, 2e9],
    ] as const) {
      host.spend(pct);
      host.state.available = available;
      at(T0 + 1_000 + i * 15_000);
      await c.sample();
    }
    expect(c.take()).toEqual([]); // the minute is still open

    host.spend(50);
    at(T0 + MINUTE + 1_000); // next minute: the first one closes
    await c.sample();
    const [summary, ...rest] = c.take();
    expect(rest).toEqual([]);
    expect(HostMetricsSchema.parse(summary)).toEqual(summary);
    expect(summary).toMatchObject({
      host: "web-1",
      windowStart: "2026-12-29T10:00:00.000Z",
      windowEnd: "2026-12-29T10:01:00.000Z",
      samples: 4,
      uptimeSeconds: 1000,
      cpu: { cores: 4, usagePct: { min: 10, avg: 40, max: 90 } },
      memory: { totalBytes: 8e9, availableBytes: { min: 1e9, avg: 2.5e9, max: 4e9 } },
      disks: [{ path: "/", totalBytes: 100e9, freeBytes: { min: 50e9, avg: 50e9, max: 50e9 } }],
    });
  });

  it("skips a first minute with only the baseline reading, rather than report 0% CPU", async () => {
    const { c, host, at } = collector();
    at(T0 + 59_000);
    await c.sample();
    host.spend(70);
    at(T0 + MINUTE + 14_000);
    await c.sample();
    at(T0 + 2 * MINUTE + 1_000);
    await c.sample();
    const sent = c.take();
    expect(sent.map((s) => s.windowStart)).toEqual(["2026-12-29T10:01:00.000Z"]);
    expect(sent[0]!.cpu.usagePct).toEqual({ min: 70, avg: 70, max: 70 });
  });

  it("leaves swap out where it cannot be read", async () => {
    const { c, host, at } = collector();
    host.state.swap = undefined;
    await c.sample();
    host.spend(5);
    at(T0 + MINUTE);
    await c.sample();
    at(T0 + 2 * MINUTE);
    await c.sample();
    const [summary] = c.take();
    expect(summary!.memory.swapUsedBytes).toBeUndefined();
    expect(HostMetricsSchema.safeParse(summary).success).toBe(true);
  });

  it("holds at most maxBufferedWindows minutes, drops the oldest, and reports the drops", async () => {
    const { c, host, at } = collector({ maxBufferedWindows: 3 });
    for (let m = 0; m < 6; m++) {
      host.spend(10);
      at(T0 + m * MINUTE);
      await c.sample();
    }
    // Minutes 0..4 have closed (minute 0 has only the baseline, so is skipped): 1, 2, 3, 4 → 3 kept.
    const kept = c.take();
    expect(kept.map((s) => s.windowStart.slice(11, 16))).toEqual(["10:02", "10:03", "10:04"]);
    expect(c.droppedWindows).toBe(1);
    // Put back (the backend was down) with newer minutes arriving: still bounded, oldest go first.
    host.spend(10);
    at(T0 + 6 * MINUTE);
    await c.sample();
    c.restore(kept);
    expect(c.take().map((s) => s.windowStart.slice(11, 16))).toEqual(["10:03", "10:04", "10:05"]);
    expect(c.droppedWindows).toBe(2);
    // The next summary says how many items were dropped during its minute.
    host.spend(10);
    at(T0 + 7 * MINUTE);
    await c.sample();
    expect(c.take()[0]!.agent.droppedItems).toBe(1);
  });

  it("reports every dropped minute through a long outage: what is delivered adds up to all drops", async () => {
    // The sequence from the review: the queue is full when each minute closes, so the minute
    // dropped then falls between two windows. Bound 3, a failed send (take, restore) every minute.
    const { c, host, at } = collector({ maxBufferedWindows: 3 });
    for (let m = 0; m < 12; m++) {
      host.spend(10);
      at(T0 + m * MINUTE);
      await c.sample();
      c.restore(c.take());
    }
    // 11 minutes closed (the first, with only the baseline reading, is skipped), 3 kept.
    expect(c.droppedWindows).toBe(7);
    // The backend is back: everything held is sent, then the next minute closes.
    const delivered = c.take();
    host.spend(10);
    at(T0 + 12 * MINUTE);
    await c.sample();
    delivered.push(...c.take());
    const reported = delivered.reduce((n, s) => n + s.agent.droppedItems, 0);
    expect(reported).toBe(c.droppedWindows);
  });

  it("reports the Agent's queue, spool size and the drops counted during each minute", async () => {
    let dropped = 10;
    const { c, host, at } = collector({
      health: {
        queuedItems: () => 7,
        droppedItems: () => dropped,
        spoolBytes: async () => 2048,
      },
    });
    await c.sample();
    host.spend(1);
    at(T0 + MINUTE);
    await c.sample();
    dropped = 15;
    at(T0 + MINUTE + 15_000);
    await c.sample();
    at(T0 + 2 * MINUTE);
    await c.sample();
    expect(c.take()[0]!.agent).toEqual({
      queuedItems: { min: 7, avg: 7, max: 7 },
      spoolBytes: { min: 2048, avg: 2048, max: 2048 },
      droppedItems: 5,
    });
  });

  it("treats a failed reading as a missing sample, never an error", async () => {
    const { c, at } = collector({
      read: async () => {
        throw new Error("statfs failed");
      },
    });
    await expect(c.sample()).resolves.toBeUndefined();
    at(T0 + MINUTE);
    await c.sample();
    expect(c.take()).toEqual([]);
  });
});

describe("reading the real machine", () => {
  it("returns sane values on this host, and leaves out a disk path that does not exist", async () => {
    const reading = await readHost([process.cwd(), "/no/such/path/bugbuster"]);
    expect(reading.cores).toBeGreaterThan(0);
    expect(reading.memory.totalBytes).toBeGreaterThan(0);
    expect(reading.memory.availableBytes).toBeGreaterThan(0);
    expect(reading.memory.availableBytes).toBeLessThanOrEqual(reading.memory.totalBytes);
    expect(reading.cpuTimes.total).toBeGreaterThanOrEqual(reading.cpuTimes.idle);
    expect(reading.disks.map((d) => d.path)).toEqual([process.cwd()]);
    expect(reading.disks[0]!.freeBytes).toBeLessThanOrEqual(reading.disks[0]!.totalBytes);
  });

  it("reads MemAvailable and swap from /proc/meminfo, not free memory", () => {
    const text = [
      "MemTotal:       16000000 kB",
      "MemFree:          500000 kB",
      "MemAvailable:    9000000 kB",
      "SwapTotal:       2000000 kB",
      "SwapFree:        1500000 kB",
    ].join("\n");
    expect(parseMeminfo(text)).toEqual({
      totalBytes: 16000000 * 1024,
      availableBytes: 9000000 * 1024,
      swapUsedBytes: 500000 * 1024,
    });
    expect(parseMeminfo("MemTotal: 1 kB\n")).toBeUndefined(); // a kernel without MemAvailable
  });
});

describe("metrics settings from the environment", () => {
  it("is on unless BUGBUSTER_AGENT_METRICS says off, and takes a host name and disk paths", () => {
    expect(metricsConfigFromEnv({})).toEqual({ enabled: true });
    for (const off of ["off", "false", "0", "no", " OFF "]) {
      expect(metricsConfigFromEnv({ BUGBUSTER_AGENT_METRICS: off }).enabled).toBe(false);
    }
    expect(metricsConfigFromEnv({ BUGBUSTER_AGENT_METRICS: "on" }).enabled).toBe(true);
    expect(
      metricsConfigFromEnv({
        BUGBUSTER_AGENT_HOST: " db-2 ",
        BUGBUSTER_AGENT_DISK_PATHS: "/, /var/lib/mongo,,",
      }),
    ).toEqual({ enabled: true, host: "db-2", diskPaths: ["/", "/var/lib/mongo"] });
  });
});

describe("DiskSpool health", () => {
  let dir: string;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("reports its size, and counts the items of batches it evicts or lets expire", async () => {
    dir = await mkdtemp(join(tmpdir(), "bb-spool-"));
    let now = Date.now(); // expiry compares with the files' real mtimes
    const spool = new DiskSpool({ dir, maxBytes: 30, ttlMs: 1000, now: () => now });
    expect(
      await new DiskSpool({ dir: join(dir, "missing"), maxBytes: 1, ttlMs: 1 }).sizeBytes(),
    ).toBe(0);

    await spool.write(Buffer.from("a\nb\n")); // 2 items, 4 bytes
    expect(await spool.sizeBytes()).toBe(4);
    await spool.write(Buffer.from("x".repeat(28) + "\n")); // 29 bytes: evicts the first batch
    expect(spool.droppedItems).toBe(2);
    expect(await spool.sizeBytes()).toBe(29);

    await writeFile(join(dir, "0-old.ndjson"), "1\n2\n3\n");
    now += 10_000; // everything is past its TTL now
    expect(await spool.drainAll()).toEqual([]);
    expect(spool.droppedItems).toBe(2 + 1 + 3);
  });
});
