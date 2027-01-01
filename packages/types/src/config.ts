import { z } from "zod";
import { LogLevelSchema } from "./log.js";
import {
  DEFAULT_METRICS_MAX_BUFFERED_WINDOWS,
  DEFAULT_METRICS_SAMPLE_INTERVAL_MS,
  MAX_METRIC_DISK_PATH_CHARS,
  MAX_METRIC_DISKS,
  MAX_METRIC_HOST_CHARS,
} from "./metric.js";

/**
 * Numeric budgets from ingest-pipeline.md's "Budgets" table / blueprint plate reference. These are
 * DEFAULTS, not hard constants — each is overridable per deployment — but the defaults themselves
 * are the documented design targets, not arbitrary round numbers.
 */
export const DEFAULT_RING_BUFFER_BYTES = 8 * 1024 * 1024; // 8 MB SDK memory ceiling
export const DEFAULT_LOG_BUFFER_BYTES = 4 * 1024 * 1024; // 4 MB — logs get their OWN ring, so a log flood can never evict an exception
export const DEFAULT_LOG_RETENTION_DAYS = 1;
/** With S3 archiving on, how long past the retention the TTL index waits before deleting a line the archiver never got to. */
export const DEFAULT_LOG_ARCHIVE_GRACE_DAYS = 2;
export const DEFAULT_MAX_LIVE_FINGERPRINTS = 10_000; // per process, per window
export const DEFAULT_FLUSH_MAX_BATCH_BYTES = 512 * 1024; // ~512 KB
export const DEFAULT_FLUSH_MAX_DELAY_MS = 5_000; // ~5s
export const DEFAULT_LOG_FLUSH_DELAY_MS = 1_000; // log lines wait at most ~1s (or until a batch fills)
export const DEFAULT_SHUTDOWN_FLUSH_TIMEOUT_MS = 2_000; // <=2s, never delay a deploy
export const DEFAULT_CONNECT_TIMEOUT_MS = 2_000;
export const DEFAULT_TOTAL_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_CIRCUIT_BREAKER_FAILURE_THRESHOLD = 5;
export const DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS = 30_000;

export const SdkConfigSchema = z.object({
  /** Project/org label used for local diagnostics; auth against the backend uses apiKey. */
  project: z.string().min(1),
  apiKey: z.string().min(1),
  environment: z.string().min(1).default("production"),
  release: z.string().min(1).optional(),
  /**
   * Path the SDK probes to detect a running Agent (ingest-pipeline.md §6.3's dual-mode
   * requirement). If unreachable, the SDK falls back to HttpTransport — the documented
   * browser/mobile/serverless path, and a dev-only convenience for backend services before the
   * Agent exists (see packages/sdk-node/README.md).
   */
  agentSocketPath: z.string().min(1).default("/var/run/bugbuster/agent.sock"),
  backendUrl: z.string().url().optional(), // required only when falling back to HttpTransport
  ringBufferBytes: z.number().int().positive().default(DEFAULT_RING_BUFFER_BYTES),
  /**
   * Byte cap for log lines waiting to be sent — separate from `ringBufferBytes` on purpose, so a
   * log flood can never evict an exception. Lines are encoded within milliseconds of being written
   * and sent when a batch fills or `logFlushDelayMs` passes, so this only fills when lines arrive
   * faster than they can be sent (a slow or unreachable backend). Past it, lines are dropped and
   * counted.
   */
  logBufferBytes: z.number().int().positive().default(DEFAULT_LOG_BUFFER_BYTES),
  maxLiveFingerprints: z.number().int().positive().default(DEFAULT_MAX_LIVE_FINGERPRINTS),
  flushMaxBatchBytes: z.number().int().positive().default(DEFAULT_FLUSH_MAX_BATCH_BYTES),
  flushMaxDelayMs: z.number().int().positive().default(DEFAULT_FLUSH_MAX_DELAY_MS),
  /**
   * The longest a log line waits before it is sent. Lines also go as soon as a batch reaches
   * `flushMaxBatchBytes`, so a busy service sends full batches well before this; a quiet one sends
   * what it has after this long. Errors keep `flushMaxDelayMs`: they are folded, not sent per line.
   */
  logFlushDelayMs: z.number().int().positive().default(DEFAULT_LOG_FLUSH_DELAY_MS),
  shutdownFlushTimeoutMs: z.number().int().positive().default(DEFAULT_SHUTDOWN_FLUSH_TIMEOUT_MS),
  /**
   * Lowest severity the SDK will record as a log line. Anything below it is discarded at the very
   * top of the hot path (one integer compare — before sampling, before any allocation), so a
   * chatty `debug` call costs essentially nothing in production. Does not affect exceptions.
   */
  minLogLevel: LogLevelSchema.default("info"),
});
export type SdkConfig = z.infer<typeof SdkConfigSchema>;

export const AgentConfigSchema = z.object({
  socketPath: z.string().min(1).default("/var/run/bugbuster/agent.sock"),
  backendUrl: z.string().url(),
  /**
   * v1 assumption: one Agent instance serves the one organization whose services run on this
   * host, so one API key is enough. Multi-org-per-host would need a per-connection key instead —
   * not needed at pilot scale (§10's growth triggers), so not built.
   */
  apiKey: z.string().min(1),
  diskSpoolPath: z.string().min(1).optional(),
  diskSpoolMaxBytes: z.number().int().positive().optional(),
  connectTimeoutMs: z.number().int().positive().default(DEFAULT_CONNECT_TIMEOUT_MS),
  totalTimeoutMs: z.number().int().positive().default(DEFAULT_TOTAL_TIMEOUT_MS),
  maxRetries: z.number().int().nonnegative().default(DEFAULT_MAX_RETRIES),
  circuitBreakerFailureThreshold: z
    .number()
    .int()
    .positive()
    .default(DEFAULT_CIRCUIT_BREAKER_FAILURE_THRESHOLD),
  circuitBreakerCooldownMs: z
    .number()
    .int()
    .positive()
    .default(DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS),
  /**
   * Host metrics (metric.ts): CPU, memory, disk and uptime, one summary per minute. On by default,
   * so a host shows up with no application change. Never spooled to disk: while the backend is
   * unreachable at most `maxBufferedWindows` minutes are held in memory, oldest dropped first.
   */
  metrics: z
    .object({
      enabled: z.boolean().default(true),
      /** Overrides `os.hostname()`. */
      host: z.string().min(1).max(MAX_METRIC_HOST_CHARS).optional(),
      /** Filesystems to report free space for, by any path on them. */
      diskPaths: z
        .array(z.string().min(1).max(MAX_METRIC_DISK_PATH_CHARS))
        .min(1)
        .max(MAX_METRIC_DISKS)
        .default(["/"]),
      sampleIntervalMs: z.number().int().positive().default(DEFAULT_METRICS_SAMPLE_INTERVAL_MS),
      maxBufferedWindows: z.number().int().positive().default(DEFAULT_METRICS_MAX_BUFFERED_WINDOWS),
    })
    // prefault, not default: {} goes through the schema, so the fields' own defaults apply.
    .prefault({}),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

export const BackendConfigSchema = z.object({
  port: z.number().int().positive().default(8080),
  controlDbUri: z.string().min(1),
  ingestMaxBodyBytes: z
    .number()
    .int()
    .positive()
    .default(DEFAULT_FLUSH_MAX_BATCH_BYTES * 4),
  /**
   * How long log lines are kept before MongoDB's TTL monitor deletes them (days). Logs are the one
   * data type here that grows without bound — unlike issues, which fold — so retention is a
   * first-class setting, not an afterthought. 0 disables expiry (logs are kept forever; only do
   * that if you are managing disk some other way).
   */
  logRetentionDays: z.number().int().nonnegative().default(DEFAULT_LOG_RETENTION_DAYS),
  /**
   * Secret that authorizes the admin routes (`POST /admin/orgs`). Unset = those routes don't exist
   * (404), which is the default: a deployment that never sets it exposes no admin surface at all.
   * At least 32 characters, because it is the one credential that can mint new tenants.
   */
  adminToken: z.string().min(32, "adminToken must be at least 32 characters").optional(),
  /**
   * Email alerts, sent through Brevo from the operator's own Brevo account. Unset = no alerts are
   * ever sent (organizations can still save their alert settings; they take effect once this is
   * configured).
   */
  alerts: z
    .object({
      brevoApiKey: z.string().min(1),
      /** The sender address, verified in Brevo. */
      from: z.string().email(),
      fromName: z.string().min(1).default("BugBuster"),
      /** Where the dashboard is served; makes each alert link to its issue. */
      dashboardUrl: z.string().url().optional(),
      /** Most alert emails one organization gets per hour; the rest wait and go out together. */
      maxEmailsPerHour: z.number().int().positive().default(10),
    })
    .optional(),
  /**
   * Secret for the routes a scheduler calls: `/internal/alerts/run` (sends pending alerts) and
   * `/internal/logs/archive` (archives expired logs). Unset = those routes don't exist (404).
   */
  cronSecret: z.string().min(16, "cronSecret must be at least 16 characters").optional(),
  /**
   * Archives log lines to S3 (or an S3-compatible store) before they are deleted. Unset = no
   * archiving: the TTL index deletes lines once they are `logRetentionDays` old.
   *
   * Set, the archiver (`/internal/logs/archive`, or `pnpm archive-logs`) uploads each hour of an
   * org's lines once the whole hour is past the retention, as one gzipped NDJSON object, and only
   * then deletes them. The TTL index stays as a backstop, `graceDays` later, so a broken archiver
   * cannot let the database fill up again; a line the archiver has not reached by then is lost.
   */
  logArchive: z
    .object({
      bucket: z.string().min(1),
      region: z.string().min(1),
      /** Prepended to every object key, e.g. "bugbuster/". */
      prefix: z.string().default(""),
      /** For S3-compatible stores (R2, MinIO, B2). Unset = AWS S3. */
      endpoint: z.string().url().optional(),
      forcePathStyle: z.boolean().default(false),
      /** Unset = the AWS SDK's default credential chain. */
      accessKeyId: z.string().min(1).optional(),
      secretAccessKey: z.string().min(1).optional(),
      graceDays: z.number().int().nonnegative().default(DEFAULT_LOG_ARCHIVE_GRACE_DAYS),
    })
    .refine((a) => (a.accessKeyId === undefined) === (a.secretAccessKey === undefined), {
      message: "set both the access key id and the secret access key, or neither",
    })
    .optional(),
});
export type BackendConfig = z.infer<typeof BackendConfigSchema>;
