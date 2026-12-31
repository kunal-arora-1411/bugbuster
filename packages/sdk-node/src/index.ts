import { createRequire } from "node:module";
import type { ServiceContext } from "@bugbusterhq/types";
import { SdkConfigSchema, type SdkConfig } from "@bugbusterhq/types";
import { RingBuffer } from "./ring-buffer.js";
import { createSampler } from "./sampler.js";
import { createDropCounters } from "./drop-counters.js";
import { createCaptureEngine, type CaptureEngine } from "./capture.js";
import type { RawCapture } from "./raw-capture.js";
import { FoldTable } from "./worker/fold.js";
import { fingerprintOfError, processCapture } from "./worker/pipeline.js";
import { StackCache } from "./worker/stack-cache.js";
import { RouteTable, requestLogLine, type RequestRecord } from "./worker/routes.js";
import { encodeLogLine, withService } from "./worker/log.js";
import { buildEnvelope, encodeEnvelope } from "./worker/serialize.js";
import { createLogApi, type LogApi } from "./logger.js";
import { HttpTransport } from "./transport/http-transport.js";
import { isAgentSocketAvailable, UdsTransport } from "./transport/uds-transport.js";
import type { Transport } from "./transport/transport.js";
import { SuppressionState, applyDirectives } from "./directives.js";

export type { CaptureEngine } from "./capture.js";
export { RingBuffer } from "./ring-buffer.js";
export { runWithContext, getCurrentContext, type BugBusterContext } from "./context.js";
export {
  instrumentFetch,
  newSpanId,
  newTraceId,
  noteDownstreamResponse,
  traceFromHeaders,
  traceHeaders,
  type InstrumentFetchOptions,
  type ResponseHeadersLike,
} from "./trace-propagation.js";
export { FoldTable } from "./worker/fold.js";
export { computeFingerprint, computeCoarsenedFingerprint } from "./worker/fingerprint.js";
export { HttpTransport } from "./transport/http-transport.js";
export { UdsTransport, isAgentSocketAvailable } from "./transport/uds-transport.js";
export type { Transport } from "./transport/transport.js";
export {
  createExpressIntegration,
  type BugBusterExpressIntegration,
  type ExpressIntegrationOptions,
  type ExpressRequestLike,
} from "./integrations/express.js";
export { createLogApi, type LogApi, type LogFields } from "./logger.js";
export { createLogStream, type LogStreamOptions } from "./integrations/log-stream.js";
export type { RequestRecord } from "./worker/routes.js";

/**
 * The longest one fold pass holds the event loop. Errors are folded a slice at a time as they
 * arrive, never a whole flush window at once, so a storm of tens of thousands of errors does not
 * freeze the host application for the length of that work.
 */
const FOLD_SLICE_MS = 3;
/**
 * The longest a fold pass runs while the ring is more than half full: errors are arriving faster
 * than short passes fold them, and a slightly longer pause now beats dropping errors later.
 */
const FOLD_SLICE_UNDER_PRESSURE_MS = 10;
/** How many captures a fold pass takes between clock checks. */
const FOLD_CHUNK = 16;

// Read from this package's own package.json (one level up from both src/ and dist/) so the version
// the backend sees can never drift from the version that was published.
const SDK_VERSION: string = (
  createRequire(import.meta.url)("../package.json") as { version: string }
).version;

export interface BugBusterClient extends CaptureEngine {
  /**
   * `client.log.info("order placed", { orderId })` — application logs, stored line-by-line and
   * searchable in the dashboard's Logs view. Sugar over `captureLog`.
   */
  log: LogApi;
  /**
   * The fingerprint `error` is grouped under in this service — what an X-BB-Cause response
   * header carries (docs/architecture/root-cause-graph.md). Undefined if it can't be computed.
   */
  fingerprintOf(error: Error): string | undefined;
  /**
   * Counts one finished request in its route's totals (request logs grouped per route — the
   * Express integration calls it when `logRequests: { group: true }`). Never throws.
   */
  recordRequest(record: RequestRecord): void;
  /** Forces an immediate flush of everything currently held, bounded by shutdownFlushTimeoutMs. */
  shutdown(): Promise<void>;
}

export function init(rawConfig: unknown): BugBusterClient {
  const config: SdkConfig = SdkConfigSchema.parse(rawConfig);

  const ring = new RingBuffer<RawCapture>(config.ringBufferBytes);
  // Logs get their own buffer: they are far more frequent than exceptions, and sharing one ring
  // would let a burst of `info` lines evict the next real exception (see CaptureEngineDeps.logRing).
  const logRing = new RingBuffer<RawCapture>(config.logBufferBytes);
  const sampler = createSampler({ error: 1, log: 1, span: 1 });
  const counters = createDropCounters();
  const foldTable = new FoldTable(config.maxLiveFingerprints);
  const seenFingerprints = new Set<string>();
  const suppression = new SuppressionState();
  // Errors fingerprinted early, to name them in a response header; the flush reuses the result.
  const fingerprintCache = new WeakMap<Error, string>();
  // Fingerprint and top frame per stack: a repeated error is parsed and hashed once.
  const stackCache = new StackCache(config.project);
  // Fingerprints first seen since the last flush drained the fold table.
  let newFingerprintsThisWindow = new Set<string>();

  const serviceContext: ServiceContext = {
    name: config.project,
    version: config.release ?? "0.0.0",
    environment: config.environment,
  };
  // Serialized once here rather than once per line. A receiver that fills each line's service in
  // from a `service` item gets it once per batch; any other gets it on every line (logBatch).
  const serviceJson = JSON.stringify(serviceContext);
  const serviceLine = `${JSON.stringify({ type: "service", priority: 9, payload: serviceContext })}\n`;
  // Lines are budgeted as if they carried the service, so a batch fits either way.
  const serviceBytes = Buffer.byteLength(`,"service":${serviceJson}`, "utf8");
  /**
   * Log lines encoded and waiting to be sent, in write order, as finished NDJSON lines: sending a
   * batch is a join, nothing more. Capped at logBufferBytes of real encoded bytes; it fills only
   * if lines arrive faster than they can be sent (a slow or unreachable backend).
   */
  const outbox = new RingBuffer<string>(config.logBufferBytes);
  // Request logs grouped per route, when the Express integration is asked to group them.
  const routeTable = new RouteTable();

  // Dual-mode requirement (ingest-pipeline.md §6.3): prefer the Agent whenever one is actually
  // running on this host — that's the required v1 path for backend services. HttpTransport is
  // the fallback: real for browser/mobile/serverless, a dev/test convenience everywhere else
  // before an Agent is deployed. Checked once at init(), not per-flush — an Agent appearing or
  // disappearing mid-process is not a case v1 handles (a restart picks up the change).
  const transport: Transport = isAgentSocketAvailable(config.agentSocketPath)
    ? new UdsTransport({ socketPath: config.agentSocketPath })
    : new HttpTransport({
        url: config.backendUrl ?? "http://localhost:0/ingest",
        apiKey: config.apiKey,
      });

  /**
   * Errors are folded soon after they are captured, a short slice at a time, rather than held in
   * the ring until the flush. The ring then only ever holds the errors of the last few moments, so
   * its byte cap is reached only if errors keep arriving faster than they can be folded; and no
   * single pass freezes the app for long. Memory is bounded by the fold table (distinct
   * fingerprints, capped by maxLiveFingerprints), not by how many times an error repeats.
   */
  function foldOne(raw: RawCapture): void {
    if (raw.kind === "log") {
      queueLogLine(raw);
      return;
    }
    processCapture(raw, {
      foldTable,
      fingerprintCache,
      stackCache,
      seenFingerprints,
      newFingerprintsThisFlush: newFingerprintsThisWindow,
      serviceContext,
      defaultRelease: config.release,
    });
  }

  /**
   * Log lines get the same treatment as errors, for the same reason: each is encoded within
   * milliseconds of being written, a slice at a time, instead of every line of a window being
   * built at once at the flush — which froze the app for hundreds of milliseconds on a busy
   * service, and made the buffer hold whole windows of raw lines (most of them dropped).
   */
  function queueLogLine(raw: RawCapture): void {
    let line: string;
    try {
      line = encodeLogLine(raw) + "\n";
    } catch {
      counters.droppedBufferFull++; // a line that cannot be encoded (an invalid timestamp)
      return;
    }
    if (!outbox.claim(line, Buffer.byteLength(line, "utf8") + serviceBytes)) {
      counters.droppedBufferFull++;
      return;
    }
    // A full batch goes now, not at the next timer: on a busy service lines leave every few
    // milliseconds, in batches of flushMaxBatchBytes.
    if (outbox.usedBytes >= config.flushMaxBatchBytes) requestLogSend();
  }

  /**
   * One of a route's example requests, as its log line: written when the window ends, but with the
   * request's own time and trace, and subject to the same level filter and sampling as any line.
   */
  function queueRequestLine(record: RequestRecord, kept: Parameters<typeof requestLogLine>[1]) {
    const { level, message, fields } = requestLogLine(record, kept);
    if (!engine.isLogLevelEnabled(level)) return;
    if (!sampler.keep("log")) {
      counters.sampledOut++;
      return;
    }
    queueLogLine({
      kind: "log",
      level,
      message,
      fields,
      context: record.context,
      timestampMs: record.timestampMs,
    });
  }

  const waiting = (): number => ring.length + logRing.length;
  // Errors and log lines take turns, a chunk each, so a flood of one cannot starve the other.
  let logsNext = false;

  /** Processes captures for one slice of time, at most `max` of them. Returns how many it did. */
  function foldSlice(max: number): number {
    const pressed =
      ring.usedBytes * 2 > ring.capacityBytes || logRing.usedBytes * 2 > logRing.capacityBytes;
    const deadline = performance.now() + (pressed ? FOLD_SLICE_UNDER_PRESSURE_MS : FOLD_SLICE_MS);
    let folded = 0;
    while (folded < max && waiting() > 0) {
      const source = (logsNext && logRing.length > 0) || ring.length === 0 ? logRing : ring;
      logsNext = !logsNext;
      for (const raw of source.take(Math.min(FOLD_CHUNK, max - folded))) {
        foldOne(raw);
        folded++;
      }
      if (performance.now() >= deadline) break;
    }
    return folded;
  }

  let foldScheduled = false;
  function scheduleFold(): void {
    if (foldScheduled) return;
    foldScheduled = true;
    // Unref'd, like the flush timer: folding must never be what keeps the process alive.
    setImmediate(foldPass).unref();
  }
  function foldPass(): void {
    foldScheduled = false;
    try {
      foldSlice(Infinity);
    } catch {
      // Never throw into the event loop from the SDK (ingest-pipeline.md §3.1 rule 1).
    }
    if (waiting() > 0) scheduleFold();
  }

  /**
   * Processes what is waiting now, yielding between slices. Captures made meanwhile are left for
   * the next pass, so a storm that never lets up cannot keep a flush from sending.
   */
  async function foldBacklog(): Promise<void> {
    let remaining = waiting();
    while (remaining > 0 && waiting() > 0) {
      remaining -= foldSlice(remaining);
      if (remaining > 0 && waiting() > 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
  }

  const engine = createCaptureEngine({
    ring,
    logRing,
    sampler,
    counters,
    minLogLevel: config.minLogLevel,
    onCapture: scheduleFold,
  });
  let retryAfterUntilMs = 0;

  /** Sends one encoded envelope; applies any directives. Returns false if the transport failed. */
  async function sendPayload(payload: Buffer): Promise<boolean> {
    try {
      const directives = await transport.send(payload);
      if (directives) {
        applyDirectives(directives, sampler, suppression);
        if (directives.retryAfterSeconds !== undefined) {
          retryAfterUntilMs = Date.now() + directives.retryAfterSeconds * 1000;
        }
      }
      return true;
    } catch {
      // Transport failure: the batch is lost, but the app is unaffected and drops stay counted
      // going forward (ingest-pipeline.md §3.4/§7.2) — never throw out of the flush loop.
      return false;
    }
  }

  // One flush at a time. Without this, shutdown()'s flush could find the buffers already drained
  // by a periodic flush that was still sending, finish at once, and let the process exit with
  // that batch in flight — lost, and not counted anywhere.
  let flushing: Promise<void> = Promise.resolve();
  let flushBusy = false;
  /** `logsOnly`: send the waiting log lines, and leave errors for the next full flush. */
  function flush(logsOnly = false): Promise<void> {
    const run = async () => {
      flushBusy = true;
      try {
        await flushOnce(logsOnly);
      } catch {
        // Never let a flush reject: it would surface as an unhandled rejection in the host app.
      } finally {
        flushBusy = false;
      }
    };
    flushing = flushing.then(run, run);
    return flushing;
  }

  /**
   * Log lines as one body: after a `service` line for a receiver known to fill it in, otherwise
   * each with its service put back — byte for byte the line it always was.
   */
  function logBatch(lines: string[]): Buffer {
    const text = transport.fillsInService?.()
      ? serviceLine + lines.join("")
      : lines.map((line) => withService(line, serviceJson)).join("");
    return Buffer.from(text, "utf8");
  }

  let logSendQueued = false;
  /** Queues one logs-only flush, behind any flush already running; repeat calls meanwhile no-op. */
  function requestLogSend(): void {
    if (logSendQueued) return;
    logSendQueued = true;
    void flush(true).finally(() => {
      logSendQueued = false;
    });
  }

  /** The backend could not be reached: every waiting line is dropped and counted, never retried. */
  function dropWaitingLogs(alsoDropped: number): void {
    counters.droppedQuota += alsoDropped + outbox.length;
    outbox.drain();
  }

  /**
   * Sends the log lines waiting now, in batches of at most flushMaxBatchBytes. Lines written while
   * it sends wait for the next send, so a steady stream cannot keep this loop going.
   */
  async function sendWaitingLogs(): Promise<void> {
    let remaining = outbox.length;
    while (remaining > 0 && outbox.length > 0) {
      // The backend asked us to pause: the rest waits, within logBufferBytes.
      if (Date.now() < retryAfterUntilMs) return;
      const lines = outbox.takeBytes(config.flushMaxBatchBytes);
      remaining -= lines.length;
      if (!(await sendPayload(logBatch(lines)))) {
        dropWaitingLogs(lines.length);
        return;
      }
    }
  }

  async function flushOnce(logsOnly: boolean): Promise<void> {
    // X-BB-Retry-After (§7.1): honor a server-requested pause before attempting to send again.
    // Capture and folding keep running underneath — only the network send is withheld. Errors are
    // counted in the fold table meanwhile; log lines wait in the outbox, within its byte cap.
    if (Date.now() < retryAfterUntilMs) return;

    // Most errors and lines were processed as they arrived; this does whatever is still waiting.
    await foldBacklog();
    if (logsOnly) {
      await sendWaitingLogs();
      return;
    }

    // Drained together, synchronously, so a fold pass cannot land between the two.
    const newFingerprintsThisFlush = newFingerprintsThisWindow;
    newFingerprintsThisWindow = new Set();
    const { deltas, exemplars } = foldTable.drain();

    // The window's grouped request logs: each route's totals go with the error path; its example
    // requests become log lines like any other, queued now so they ride in this flush.
    const { deltas: routes, examples } = routeTable.drain(serviceContext);
    for (const { record, kept } of examples) queueRequestLine(record, kept);

    if (deltas.length === 0 && routes.length === 0 && outbox.length === 0) return;

    // One flush can serialize to more than the backend's request-size limit; a single oversize
    // POST is rejected whole (413), losing everything in it — errors included. So the error path
    // (folds, exemplars, drop counters) rides in the FIRST envelope, with at most one batch of log
    // lines, and the rest of the lines follow in batches of their own. The drop counters ride in
    // the first envelope only: the Agent and backend sum every meta record they receive.
    const firstLines = outbox.takeBytes(config.flushMaxBatchBytes);
    const sentMeta = { ...counters };
    const head = encodeEnvelope(
      buildEnvelope({
        deltas,
        exemplars,
        meta: sentMeta,
        sdkVersion: SDK_VERSION,
        newFingerprints: newFingerprintsThisFlush,
        isSuppressed: (fp) => suppression.isSuppressed(fp),
        routes,
      }),
    );
    const first = firstLines.length > 0 ? Buffer.concat([head, logBatch(firstLines)]) : head;
    if (!(await sendPayload(first))) {
      // Every line this flush does not send is COUNTED rather than lost silently (§3.4); the
      // count is reported by the next flush that gets through.
      dropWaitingLogs(firstLines.length);
      return;
    }
    counters.consume(sentMeta);
    await sendWaitingLogs();
  }

  // Unref'd: this timer must never be the reason the host process fails to exit
  // (ingest-pipeline.md §3.1 rule 6).
  // A tick that finds a flush still running skips: the next one picks up whatever arrived.
  const timer = setInterval(() => {
    if (!flushBusy) void flush();
  }, config.flushMaxDelayMs);
  timer.unref();
  // Log lines wait at most about logFlushDelayMs; a full batch has already gone before this fires.
  const logTimer = setInterval(() => {
    if (outbox.length > 0) requestLogSend();
  }, config.logFlushDelayMs);
  logTimer.unref();

  return {
    ...engine,
    log: createLogApi(engine.captureLog),
    recordRequest(record) {
      try {
        routeTable.record(record);
      } catch {
        // Never throw into the host app's request handling (ingest-pipeline.md §3.1 rule 1).
      }
    },
    fingerprintOf(error) {
      try {
        return fingerprintOfError(error, serviceContext.name, fingerprintCache, stackCache);
      } catch {
        return undefined;
      }
    },
    async shutdown() {
      clearInterval(timer);
      clearInterval(logTimer);
      // Sending and closing share one time limit, so shutdown never delays a deploy past it.
      const deadline = Date.now() + config.shutdownFlushTimeoutMs;
      // flush() queues behind a flush already in progress, so this waits for that one's send too.
      let timeout: NodeJS.Timeout | undefined;
      await Promise.race([
        flush(),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, config.shutdownFlushTimeoutMs);
        }),
      ]);
      clearTimeout(timeout); // left running, it would hold the process open for the whole limit
      // A kept connection to the Agent ends, once the Agent has read what was sent on it; a later
      // send would reopen it.
      await transport.close?.(Math.max(0, deadline - Date.now()));
    },
  };
}
