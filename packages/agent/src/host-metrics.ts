import { readFile, statfs } from "node:fs/promises";
import { cpus, freemem, loadavg, totalmem, uptime } from "node:os";
import {
  DEFAULT_METRICS_MAX_BUFFERED_WINDOWS,
  DEFAULT_METRICS_SAMPLE_INTERVAL_MS,
  MAX_METRIC_DISKS,
  type Gauge,
  type HostMetrics,
} from "@bugbusterhq/types";

/**
 * Host metrics (packages/types/src/metric.ts): the Agent samples the machine every 15 s and keeps
 * one summary per wall-clock minute — min, average and max of each gauge — ready for the next
 * flush. Everything comes from Node's `os`, `fs.statfs` and `/proc/meminfo`: no dependency, and
 * nothing that needs privileges.
 *
 * Metrics are context for errors and must never cost them anything, so the summaries wait in a
 * bounded in-memory queue, never in the disk spool: while the backend is unreachable at most
 * `maxBufferedWindows` minutes are held, and past that the oldest are dropped and counted.
 */

/** One reading of the machine. CPU comes as cumulative times; usage is the change between two. */
export interface HostReading {
  cpuTimes: { idle: number; total: number };
  cores: number;
  load: [number, number, number];
  memory: { totalBytes: number; availableBytes: number; swapUsedBytes?: number };
  disks: { path: string; totalBytes: number; freeBytes: number }[];
  uptimeSeconds: number;
}

/** What the Agent reports about itself, read at each sample. */
export interface AgentHealthSource {
  /** Items waiting for the next send. */
  queuedItems(): number;
  /** Items discarded since the Agent started (a running total; each summary reports its change). */
  droppedItems(): number;
  /** Bytes in the disk spool. */
  spoolBytes(): Promise<number>;
}

export interface HostMetricsCollectorOptions {
  host: string;
  diskPaths: readonly string[];
  sampleIntervalMs?: number;
  maxBufferedWindows?: number;
  health?: AgentHealthSource;
  /** Replaces the real machine in tests. */
  read?: (diskPaths: readonly string[]) => Promise<HostReading>;
  now?: () => number;
}

const MS_PER_MINUTE = 60_000;

/** Accumulates one gauge's samples. */
class GaugeAcc {
  private min = Infinity;
  private max = -Infinity;
  private sum = 0;
  private n = 0;

  add(value: number): void {
    if (!Number.isFinite(value)) return;
    const v = Math.max(0, value);
    this.min = Math.min(this.min, v);
    this.max = Math.max(this.max, v);
    this.sum += v;
    this.n++;
  }

  get empty(): boolean {
    return this.n === 0;
  }

  /** `digits` decimals; bytes and counts are whole numbers. */
  result(digits = 0): Gauge {
    const round = (v: number) => Math.round(v * 10 ** digits) / 10 ** digits;
    if (this.n === 0) return { min: 0, avg: 0, max: 0 };
    return { min: round(this.min), avg: round(this.sum / this.n), max: round(this.max) };
  }
}

interface Window {
  minute: number;
  samples: number;
  cores: number;
  uptimeSeconds: number;
  cpuPct: GaugeAcc;
  load: [GaugeAcc, GaugeAcc, GaugeAcc];
  memoryTotalBytes: number;
  memoryAvailable: GaugeAcc;
  swapUsed: GaugeAcc;
  disks: Map<string, { totalBytes: number; free: GaugeAcc }>;
  queued: GaugeAcc;
  spool: GaugeAcc;
}

export class HostMetricsCollector {
  private readonly now: () => number;
  private readonly read: (diskPaths: readonly string[]) => Promise<HostReading>;
  private readonly maxBuffered: number;
  private pending: HostMetrics[] = [];
  private window?: Window;
  private previousCpu?: HostReading["cpuTimes"];
  private timer?: NodeJS.Timeout;
  private sampling = false;
  /** Summaries dropped because the queue was full, since start. */
  private droppedWindowsTotal = 0;
  /**
   * The running drop total the last summary reported up to. Each summary reports the change since
   * then, so a drop is counted once whenever it happens: in a window, or between two (a summary
   * dropped as the previous minute closes). Set at the first reading: earlier drops are not ours.
   */
  private droppedReported?: number;

  constructor(private readonly options: HostMetricsCollectorOptions) {
    this.now = options.now ?? Date.now;
    this.read = options.read ?? readHost;
    this.maxBuffered = options.maxBufferedWindows ?? DEFAULT_METRICS_MAX_BUFFERED_WINDOWS;
  }

  /** Samples now (the baseline CPU usage is measured from) and then every interval. */
  start(): void {
    void this.sample();
    this.timer = setInterval(
      () => void this.sample(),
      this.options.sampleIntervalMs ?? DEFAULT_METRICS_SAMPLE_INTERVAL_MS,
    );
    this.timer.unref();
  }

  /** Stops sampling. The minute still open is not sent: it is partial, and a restart reopens it. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Summaries dropped because the queue was full, since start. */
  get droppedWindows(): number {
    return this.droppedWindowsTotal;
  }

  /** Takes every finished summary, oldest first, for sending. */
  take(): HostMetrics[] {
    const out = this.pending;
    this.pending = [];
    return out;
  }

  /** Puts back summaries that could not be sent, ahead of any newer ones, within the bound. */
  restore(items: readonly HostMetrics[]): void {
    this.pending = [...items, ...this.pending];
    this.trim();
  }

  /** One reading. Closes the previous minute's summary first when a new minute has begun. */
  async sample(): Promise<void> {
    if (this.sampling) return; // a slow disk must not pile up readings
    this.sampling = true;
    try {
      const at = this.now();
      const minute = Math.floor(at / MS_PER_MINUTE);
      if (this.window && this.window.minute !== minute) this.close();
      // Opened before the reading is awaited, so a drop counted meanwhile lands in this minute.
      const w = (this.window ??= this.open(minute));

      const reading = await this.read(this.options.diskPaths);
      const health = this.options.health;
      const spoolBytes = health ? await health.spoolBytes().catch(() => 0) : 0;

      w.samples++;
      w.cores = reading.cores;
      w.uptimeSeconds = reading.uptimeSeconds;
      if (this.previousCpu) {
        const total = reading.cpuTimes.total - this.previousCpu.total;
        const idle = reading.cpuTimes.idle - this.previousCpu.idle;
        w.cpuPct.add(total > 0 ? Math.min(100, (1 - idle / total) * 100) : 0);
      }
      this.previousCpu = reading.cpuTimes;
      reading.load.forEach((value, i) => w.load[i]!.add(value));
      w.memoryTotalBytes = reading.memory.totalBytes;
      w.memoryAvailable.add(reading.memory.availableBytes);
      if (reading.memory.swapUsedBytes !== undefined) w.swapUsed.add(reading.memory.swapUsedBytes);
      for (const disk of reading.disks) {
        let entry = w.disks.get(disk.path);
        if (!entry) {
          if (w.disks.size >= MAX_METRIC_DISKS) continue;
          entry = { totalBytes: disk.totalBytes, free: new GaugeAcc() };
          w.disks.set(disk.path, entry);
        }
        entry.totalBytes = disk.totalBytes;
        entry.free.add(disk.freeBytes);
      }
      w.queued.add(health ? health.queuedItems() : 0);
      w.spool.add(spoolBytes);
    } catch {
      // A failed reading is a missing sample, never a crashed Agent.
    } finally {
      this.sampling = false;
    }
  }

  private droppedTotal(): number {
    return (this.options.health?.droppedItems() ?? 0) + this.droppedWindowsTotal;
  }

  private open(minute: number): Window {
    this.droppedReported ??= this.droppedTotal();
    return {
      minute,
      samples: 0,
      cores: 1,
      uptimeSeconds: 0,
      cpuPct: new GaugeAcc(),
      load: [new GaugeAcc(), new GaugeAcc(), new GaugeAcc()],
      memoryTotalBytes: 0,
      memoryAvailable: new GaugeAcc(),
      swapUsed: new GaugeAcc(),
      disks: new Map(),
      queued: new GaugeAcc(),
      spool: new GaugeAcc(),
    };
  }

  private close(): void {
    const w = this.window;
    this.window = undefined;
    // CPU usage is the change between two readings, so the Agent's very first reading has none. A
    // first minute holding only that reading is skipped rather than reported as 0% CPU.
    if (!w || w.samples === 0 || w.cpuPct.empty) return;
    const droppedTotal = this.droppedTotal();
    const droppedItems = Math.max(0, droppedTotal - (this.droppedReported ?? 0));
    this.droppedReported = droppedTotal;
    const summary: HostMetrics = {
      host: this.options.host,
      windowStart: new Date(w.minute * MS_PER_MINUTE).toISOString(),
      windowEnd: new Date((w.minute + 1) * MS_PER_MINUTE).toISOString(),
      samples: w.samples,
      uptimeSeconds: Math.round(w.uptimeSeconds),
      cpu: {
        cores: Math.max(1, w.cores),
        usagePct: w.cpuPct.result(1),
        load1: w.load[0].result(2),
        load5: w.load[1].result(2),
        load15: w.load[2].result(2),
      },
      memory: {
        totalBytes: w.memoryTotalBytes,
        availableBytes: w.memoryAvailable.result(),
        ...(w.swapUsed.empty ? {} : { swapUsedBytes: w.swapUsed.result() }),
      },
      disks: [...w.disks].map(([path, d]) => ({
        path,
        totalBytes: d.totalBytes,
        freeBytes: d.free.result(),
      })),
      agent: {
        queuedItems: w.queued.result(),
        spoolBytes: w.spool.result(),
        droppedItems,
      },
    };
    this.pending.push(summary);
    this.trim();
  }

  private trim(): void {
    const excess = this.pending.length - this.maxBuffered;
    if (excess <= 0) return;
    // Oldest first: the newest minutes say most about now. The drops a dropped summary reported
    // move to the oldest one kept, so what is finally delivered still adds up to every drop.
    const gone = this.pending.splice(0, excess);
    const carried = gone.reduce((n, m) => n + m.agent.droppedItems, 0);
    const oldest = this.pending[0];
    if (oldest && carried > 0) {
      this.pending[0] = {
        ...oldest,
        agent: { ...oldest.agent, droppedItems: oldest.agent.droppedItems + carried },
      };
    }
    this.droppedWindowsTotal += excess;
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Reading the machine                                                                         */
/* ------------------------------------------------------------------------------------------ */

/**
 * `/proc/meminfo`'s MemAvailable (what can be allocated without swapping: free memory plus the
 * page cache that can be dropped) and swap in use. Free memory alone would make every Linux host
 * with a warm page cache look out of memory.
 */
export function parseMeminfo(
  text: string,
): { totalBytes: number; availableBytes: number; swapUsedBytes: number } | undefined {
  const kb = (name: string) => {
    const m = new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, "m").exec(text);
    return m ? Number(m[1]) * 1024 : undefined;
  };
  const total = kb("MemTotal");
  const available = kb("MemAvailable");
  if (total === undefined || available === undefined) return undefined;
  const swapTotal = kb("SwapTotal") ?? 0;
  const swapFree = kb("SwapFree") ?? swapTotal;
  return {
    totalBytes: total,
    availableBytes: available,
    swapUsedBytes: Math.max(0, swapTotal - swapFree),
  };
}

async function readMemory(): Promise<HostReading["memory"]> {
  const fromProc = await readFile("/proc/meminfo", "utf8")
    .then(parseMeminfo)
    .catch(() => undefined);
  // Off Linux there is no MemAvailable or swap to read: free memory is the closest there is.
  return fromProc ?? { totalBytes: totalmem(), availableBytes: freemem() };
}

async function readDisks(paths: readonly string[]): Promise<HostReading["disks"]> {
  const disks = await Promise.all(
    paths.map(async (path) => {
      try {
        const s = await statfs(path);
        return { path, totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
      } catch {
        return undefined; // a path that does not exist (yet) is left out, not fatal
      }
    }),
  );
  return disks.filter((d) => d !== undefined);
}

export async function readHost(diskPaths: readonly string[]): Promise<HostReading> {
  const all = cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of all) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  const [load1 = 0, load5 = 0, load15 = 0] = loadavg();
  const [memory, disks] = await Promise.all([readMemory(), readDisks(diskPaths)]);
  return {
    cpuTimes: { idle, total },
    cores: Math.max(1, all.length),
    load: [load1, load5, load15],
    memory,
    disks,
    uptimeSeconds: uptime(),
  };
}
