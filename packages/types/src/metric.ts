import { z } from "zod";

/**
 * Host metrics, collected by the Agent (one per host) so an error can be read next to the state of
 * the machine it happened on: was the CPU saturated, memory or the disk full, or had the host just
 * rebooted. Context for errors, not a general monitoring product.
 *
 * The Agent samples every `DEFAULT_METRICS_SAMPLE_INTERVAL_MS` and sends one summary per host per
 * wall-clock minute: each gauge as min, average and max over the minute's samples. Aggregating at
 * the source keeps the volume fixed (one item per host per minute), and `max` keeps a short spike
 * visible that an average would hide.
 */

export const DEFAULT_METRICS_SAMPLE_INTERVAL_MS = 15_000;
/** Minutes of summaries the Agent holds while the backend is unreachable; past it, oldest go first. */
export const DEFAULT_METRICS_MAX_BUFFERED_WINDOWS = 60;
/** How long the backend keeps host metrics. Fixed, not the org's log retention. */
export const METRICS_RETENTION_DAYS = 7;
export const MAX_METRIC_HOST_CHARS = 255;
export const MAX_METRIC_DISK_PATH_CHARS = 512;
export const MAX_METRIC_DISKS = 16;

const nonNegative = z.number().finite().nonnegative();

/** One gauge over a window: the lowest, mean and highest of its samples. */
export const GaugeSchema = z.object({ min: nonNegative, avg: nonNegative, max: nonNegative });
export type Gauge = z.infer<typeof GaugeSchema>;

export const HostMetricsSchema = z.object({
  /** `os.hostname()`, or `BUGBUSTER_AGENT_HOST` when set. */
  host: z.string().min(1).max(MAX_METRIC_HOST_CHARS),
  windowStart: z.string().datetime(),
  windowEnd: z.string().datetime(),
  /** Samples the summary was made from (4 in a full minute at the default interval). */
  samples: z.number().int().positive(),
  /** Seconds since the host booted, at the end of the window: a reset shows a reboot. */
  uptimeSeconds: nonNegative,
  cpu: z.object({
    cores: z.number().int().positive(),
    /** Busy share of all cores, 0-100. */
    usagePct: GaugeSchema,
    load1: GaugeSchema,
    load5: GaugeSchema,
    load15: GaugeSchema,
  }),
  memory: z.object({
    totalBytes: nonNegative,
    /** Linux `MemAvailable` (what can be allocated without swapping), not free memory. */
    availableBytes: GaugeSchema,
    /** Left out where swap cannot be read (off Linux). */
    swapUsedBytes: GaugeSchema.optional(),
  }),
  /** One entry per configured path (default `/`); a path that cannot be read is left out. */
  disks: z
    .array(
      z.object({
        path: z.string().min(1).max(MAX_METRIC_DISK_PATH_CHARS),
        totalBytes: nonNegative,
        /** Bytes available to unprivileged users, as `df` reports them. */
        freeBytes: GaugeSchema,
      }),
    )
    .max(MAX_METRIC_DISKS),
  /** Whether the data the Agent forwards is complete. */
  agent: z.object({
    /** Items waiting for the next send: folds, examples, request groups and log lines. */
    queuedItems: GaugeSchema,
    /** Bytes in the disk spool (batches that failed to send). 0 without a spool. */
    spoolBytes: GaugeSchema,
    /**
     * Items the Agent discarded since the previous summary: shed log lines, lost batches, old
     * summaries. A summary dropped while the backend was unreachable passes its count on to the
     * oldest one kept, so the summaries delivered add up to every drop.
     */
    droppedItems: z.number().int().nonnegative(),
  }),
});
export type HostMetrics = z.infer<typeof HostMetricsSchema>;
