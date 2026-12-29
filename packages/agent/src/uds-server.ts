import { createServer, type Server, type Socket } from "node:net";
import { existsSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import type {
  BugBusterEvent,
  DropCounters,
  EnvelopeItem,
  FoldDelta,
  HostMetrics,
  Priority,
  LogEntry,
  RouteDelta,
  ServiceContext,
} from "@bugbusterhq/types";
import {
  AGENT_PROTOCOL,
  encodeControlLine,
  encodeEnvelope,
  MAX_PROTOCOL_LINE_CHARS,
  splitIntoBatches,
  SUPPRESSION_WINDOW_MS,
  type Directives,
} from "@bugbusterhq/types";
import { mergeFoldDeltas } from "./merge-fold-deltas.js";
import { mergeRouteDeltas } from "./merge-route-deltas.js";
import {
  buildMetricsEnvelope,
  buildOutgoingEnvelope,
  type PrioritizedExemplar,
  type PrioritizedLog,
} from "./build-outgoing-envelope.js";
import type { AgentHttpClient } from "./http-client.js";
import { countItems, type DiskSpool } from "./spool.js";

// Read from this package's own package.json (one level up from both src/ and dist/) so the version
// the backend sees can never drift from the version that was published.
const AGENT_VERSION: string = (
  createRequire(import.meta.url)("../package.json") as { version: string }
).version;

// Logs are the first item type whose volume is not bounded by fingerprint cardinality, so the
// Agent — a long-lived daemon every service on the host funnels through — must bound them itself.
const DEFAULT_MAX_PENDING_LOGS = 50_000;
// The line count alone does not bound memory: one line can carry an 8K-char message plus ~16 KB of
// fields, so 100k lines could be gigabytes. The byte cap is what actually protects the daemon.
const DEFAULT_MAX_PENDING_LOG_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_BATCH_BYTES = 512 * 1024; // matches the SDK's flushMaxBatchBytes default
// Priority >= this is warn/error (or higher): kept past the soft cap, up to HARD_CAP_FACTOR x.
const KEEP_PRIORITY = 3;
const HARD_CAP_FACTOR = 2;

/** Where host metrics summaries wait to be sent (host-metrics.ts). */
export interface MetricsQueue {
  /** Every finished summary, oldest first; the queue is empty afterwards. */
  take(): HostMetrics[];
  /** Puts back summaries that could not be sent. */
  restore(items: readonly HostMetrics[]): void;
  /** Stops collecting; called by UdsServer.stop() before the final flush. */
  stop?(): void;
}

export interface UdsServerOptions {
  socketPath: string;
  httpClient: AgentHttpClient;
  spool?: DiskSpool;
  flushIntervalMs?: number;
  /**
   * Host metrics to send with each flush, in their own request after everything else. Never
   * spooled: a summary that cannot be sent goes back to the queue, which bounds itself.
   */
  metrics?: MetricsQueue;
  /**
   * The client metrics are sent with, with a circuit breaker of its own. A quiet host sends only
   * metrics, so while the backend is down their failures alone would open a shared breaker, and the
   * next error would be refused. startAgent always gives one; without it, `httpClient` is used.
   */
  metricsHttpClient?: AgentHttpClient;
  /**
   * Soft cap on log lines held between flushes (default 50,000). Past it, debug/info lines are
   * shed first; warn/error lines are kept until twice the cap. Every shed line is counted into the
   * drop counters sent upstream — never silently lost.
   */
  maxPendingLogs?: number;
  /**
   * Soft cap on the serialized bytes of log lines held between flushes (default 64 MB), with the
   * same shed ladder as `maxPendingLogs`: warn/error lines are kept up to twice the cap. Whichever
   * cap is reached first applies.
   */
  maxPendingLogBytes?: number;
  /** Max serialized size of log lines per outbound request (default 512 KB, pre-compression). */
  maxBatchBytes?: number;
  /**
   * Upper bound on stop() (default 10 s): half for open SDK connections to finish, half for the
   * final send. Past it, stop() returns; what has not reached the backend by then is lost unless a
   * disk spool is configured (a failed send is spooled).
   */
  stopTimeoutMs?: number;
}

/**
 * The Agent's listener: every SDK on this host connects here over UDS. Cross-process folding
 * (ingest-pipeline.md §6.2) happens by simply accumulating fold deltas from every connection into
 * one shared pending set and merging them on the next flush — the Agent doesn't need to know how
 * many services are connected, only that they all land in the same merge.
 */
export class UdsServer {
  private readonly server: Server;
  private pendingFolds: { priority: Priority; payload: FoldDelta }[] = [];
  private pendingExemplars: PrioritizedExemplar[] = [];
  private pendingMeta: DropCounters[] = [];
  private pendingRoutes: RouteDelta[] = [];
  private pendingLogs: PrioritizedLog[] = [];
  private pendingLogBytes = 0;
  private droppedLogs = 0;
  /** Items discarded since start: shed log lines, and batches lost with no spool to keep them. */
  private droppedItemsTotal = 0;
  private timer?: NodeJS.Timeout;
  /** Connected SDKs, kept open (protocol 2) or writing one batch (protocol 1). */
  private readonly sockets = new Set<Socket>();
  /** The connections that said hello (protocol 2): the only ones the Agent ever writes to. */
  private readonly talking = new Set<Socket>();
  /**
   * Per connection, the service its log lines come from when they leave it out: set by the last
   * `service` item on that connection (envelope.ts). Lines are forwarded with it filled back in.
   */
  private readonly serviceOf = new WeakMap<Socket, ServiceContext>();
  /** The backend's latest instructions, as the line sent to every SDK; undefined until a send. */
  private directivesLine?: string;
  /** When that line last went to every SDK. */
  private directivesSentAt = 0;
  /**
   * When each fingerprint the backend named stops being suppressed, as an SDK would track it
   * (sdk-node/src/directives.ts). Used only for SDKs that never said hello, which cannot be told.
   */
  private readonly suppressedUntil = new Map<string, number>();

  constructor(private readonly options: UdsServerOptions) {
    this.server = createServer((socket) => this.handleConnection(socket));
    this.server.on("error", () => {
      // A listener-level error (e.g. a stray connection reset) must not crash the Agent process.
    });
  }

  /**
   * Items are read line by line as they arrive (agent-protocol.ts): an SDK that keeps its
   * connection open writes batch after batch on it, and one that writes a single batch and closes
   * (protocol 1) is read the same way. A connection that says hello is answered with a hello and
   * the backend's latest instructions, and gets each new set of instructions after that.
   */
  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8"); // a multi-byte character split across chunks is decoded whole
    let partial = "";
    socket.on("data", (chunk: string) => {
      let start = 0;
      for (let nl = chunk.indexOf("\n"); nl !== -1; nl = chunk.indexOf("\n", start)) {
        const line = partial + chunk.slice(start, nl);
        partial = "";
        start = nl + 1;
        this.ingestLine(line, socket);
      }
      partial += chunk.slice(start);
      // Only a broken or hostile client sends a line this long; drop it rather than buffer it.
      if (partial.length > MAX_PROTOCOL_LINE_CHARS) socket.destroy();
    });
    socket.on("end", () => {
      this.ingestLine(partial, socket); // a stream cut mid-line: the tail parses or is dropped
      partial = "";
    });
    socket.on("close", () => {
      this.sockets.delete(socket);
      this.talking.delete(socket);
    });
    socket.on("error", () => {
      // One misbehaving client connection must not affect any other client or the Agent itself.
    });
  }

  private applyResult(result: { directives?: Directives }): void {
    if (result.directives) this.updateDirectives(result.directives);
  }

  private ingestLine(line: string, socket: Socket): void {
    if (line.length === 0) return;
    try {
      const item = JSON.parse(line) as EnvelopeItem | { type: "hello" };
      if (
        item.type === "exemplar" &&
        !this.talking.has(socket) &&
        this.isSuppressed(item.payload.fingerprint)
      ) {
        // An SDK that never said hello (protocol 1) was not told the backend has enough examples
        // of this error, so the Agent drops them for it. Its count still arrives in the fold.
        return;
      }
      if (item.type === "hello") {
        this.talking.add(socket);
        socket.write(
          encodeControlLine({ type: "hello", payload: { protocol: AGENT_PROTOCOL } }) +
            (this.directivesLine ?? ""),
        );
        return;
      }
      if (item.type === "service") {
        this.serviceOf.set(socket, item.payload);
        return;
      }
      if (item.type === "log" && item.payload.service === undefined) {
        const service = this.serviceOf.get(socket);
        if (service === undefined) return; // no service to give it: it could not be stored
        this.ingestItems([{ ...item, payload: { ...item.payload, service } }]);
        return;
      }
      this.ingestItems([item]);
    } catch {
      // A corrupt or truncated line from an untrusted sender is dropped, never thrown.
    }
  }

  /**
   * Passes the backend's instructions to every connected SDK, when they change: sampling rates
   * and suppressed fingerprints. Not the pause (retryAfterSeconds) — that one is the Agent's to
   * honor (agent-protocol.ts).
   *
   * An SDK suppresses a fingerprint for SUPPRESSION_WINDOW_MS from when it is told, and the backend
   * names it on every answer for as long as it should stay suppressed. So while the list is not
   * empty, the same line goes out again halfway through the window, before the SDKs' windows run
   * out, as every answer would renew them if they sent to the backend directly.
   */
  private updateDirectives(directives: Directives): void {
    // On every answer, even an unchanged one: each naming of a fingerprint starts its window again.
    const now = Date.now();
    for (const [fingerprint, until] of this.suppressedUntil) {
      if (until <= now) this.suppressedUntil.delete(fingerprint);
    }
    for (const fingerprint of directives.suppressFingerprints) {
      this.suppressedUntil.set(fingerprint, now + SUPPRESSION_WINDOW_MS);
    }

    const { retryAfterSeconds: _ignored, ...forSdks } = directives;
    const line = encodeControlLine({ type: "directives", payload: forSdks });
    const renew =
      forSdks.suppressFingerprints.length > 0 &&
      now - this.directivesSentAt >= SUPPRESSION_WINDOW_MS / 2;
    if (line === this.directivesLine && !renew) return;
    this.directivesLine = line;
    this.directivesSentAt = now;
    for (const socket of this.talking) {
      if (socket.writable) socket.write(line);
    }
  }

  private isSuppressed(fingerprint: string): boolean {
    return (this.suppressedUntil.get(fingerprint) ?? 0) > Date.now();
  }

  private ingestItems(items: EnvelopeItem[]): void {
    for (const item of items) {
      if (item.type === "fold") {
        this.pendingFolds.push({ priority: item.priority, payload: item.payload });
      } else if (item.type === "exemplar") {
        this.pendingExemplars.push({
          priority: item.priority,
          payload: item.payload as BugBusterEvent,
        });
      } else if (item.type === "log" && item.payload.service !== undefined) {
        // Checked just above: a line with its service, the only kind that can be stored.
        this.acceptLog({ priority: item.priority, payload: item.payload as LogEntry });
      } else if (item.type === "meta") {
        this.pendingMeta.push(item.payload);
      } else if (item.type === "route") {
        this.pendingRoutes.push(item.payload);
      }
    }
  }

  /**
   * Priority-aware admission (the shed ladder, ingest-pipeline.md §8.2, applied at the Agent):
   * under a flood, chatter (debug 0, info 1) is refused once the soft cap is hit, while warn/error
   * (priority 3) are still admitted up to a hard cap. Refusals are counted, not hidden.
   */
  private acceptLog(log: PrioritizedLog): void {
    const factor = log.priority >= KEEP_PRIORITY ? HARD_CAP_FACTOR : 1;
    const countCap = (this.options.maxPendingLogs ?? DEFAULT_MAX_PENDING_LOGS) * factor;
    const byteCap = (this.options.maxPendingLogBytes ?? DEFAULT_MAX_PENDING_LOG_BYTES) * factor;
    const bytes = Buffer.byteLength(JSON.stringify(log.payload), "utf8");
    if (this.pendingLogs.length >= countCap || this.pendingLogBytes + bytes > byteCap) {
      this.droppedLogs++;
      this.droppedItemsTotal++;
      return;
    }
    this.pendingLogs.push(log);
    this.pendingLogBytes += bytes;
  }

  /** Items waiting for the next flush: folds, example events, route groups and log lines. */
  get queuedItems(): number {
    return (
      this.pendingFolds.length +
      this.pendingExemplars.length +
      this.pendingRoutes.length +
      this.pendingLogs.length
    );
  }

  /** Items this Agent discarded since it started (the disk spool counts its own). */
  get droppedItems(): number {
    return this.droppedItemsTotal;
  }

  /** Where this Agent listens. */
  get socketPath(): string {
    return this.options.socketPath;
  }

  async start(): Promise<void> {
    if (existsSync(this.options.socketPath)) {
      unlinkSync(this.options.socketPath); // stale socket file left by a previous crashed run
    }
    await new Promise<void>((resolve) => this.server.listen(this.options.socketPath, resolve));
    const interval = this.options.flushIntervalMs ?? 5000;
    this.timer = setInterval(() => void this.flush(), interval);
    this.timer.unref();
  }

  /**
   * Stops accepting connections, waits for the open ones to finish (each is an SDK writing a
   * batch), then sends everything held: a graceful restart loses nothing the Agent was holding.
   * Before, stop() only closed the socket, and up to a flush interval of errors and logs was lost
   * on every restart.
   */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.options.metrics?.stop?.();
    const half = (this.options.stopTimeoutMs ?? 10_000) / 2;
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    // Kept connections never end on their own: ask each SDK to finish. It sends what it has
    // already written, then closes; close() above resolves when the last one has.
    for (const socket of this.sockets) socket.end();
    await Promise.race([closed, sleep(half)]);
    for (const socket of this.sockets) socket.destroy(); // still there after the grace period
    await Promise.race([this.flush(), sleep(half)]);
  }

  private flushing: Promise<void> = Promise.resolve();

  /**
   * One flush at a time. A periodic flush still sending when stop() runs is waited for: its batch
   * was already taken from the pending lists, so a second flush would find nothing, return at once
   * and let the process exit with that batch in flight.
   */
  flush(): Promise<void> {
    const run = () => this.flushOnce().catch(() => undefined);
    this.flushing = this.flushing.then(run, run);
    return this.flushing;
  }

  private async flushOnce(): Promise<void> {
    // Replay anything spooled from a previous failed send first, so retried batches go out
    // before newer data — best-effort ordering, not a strict guarantee at pilot scale.
    if (this.options.spool) await this.replaySpool(this.options.spool);

    // Errors and logs first, then the host metrics in a request of their own. A host with no
    // traffic still has metrics, so an idle Agent keeps reporting.
    const payloads = this.takePendingPayloads();
    const metrics = this.options.metrics?.take() ?? [];

    let failed = false;
    for (const payload of payloads) {
      if (await this.trySend(payload)) continue;
      failed = true;
      if (this.options.spool) await this.options.spool.write(payload);
      // no spool configured: batch is lost, matching the SDK's own documented behavior when its
      // transport fails — a counted drop, not a crash.
      else this.droppedItemsTotal += countItems(payload);
    }

    if (metrics.length > 0) await this.sendMetrics(metrics, failed);
  }

  /**
   * Sends the spooled batches, oldest first, deleting each only once the backend has accepted it.
   * Skipped while the circuit breaker is open, and stopped when it opens partway: every send
   * would be refused, so the batches are left on disk untouched.
   *
   * Before, each flush emptied the spool into memory and wrote back every batch that failed. While
   * the breaker was open that was every batch, on every flush, and each write lists the whole spool
   * to apply the byte cap, so one flush took seconds once a long outage had spooled hundreds of
   * batches. The rewrite also gave each batch a fresh timestamp, so its TTL never ran out, and an
   * Agent stopped during it lost the batches not yet written back.
   *
   * A batch is deleted just after it is accepted, so an Agent killed between the two sends it again
   * on restart.
   */
  private async replaySpool(spool: DiskSpool): Promise<void> {
    const client = this.options.httpClient;
    if (client.refusing) return;
    for (const path of await spool.pending()) {
      if (client.refusing) return;
      const payload = await spool.read(path);
      if (payload === undefined) continue;
      if (await this.trySend(payload)) await spool.remove(path);
    }
  }

  /**
   * True when the backend accepted the batch. A send the open circuit breaker refused
   * (`attempted: false`) is a failure like any other: before, it was treated as sent, so during an
   * outage long enough to open the breaker new batches were neither sent nor spooled, and the
   * spool replay emptied the spool into nothing.
   */
  private async trySend(payload: Buffer): Promise<boolean> {
    try {
      const result = await this.options.httpClient.send(payload);
      if (!result.attempted) return false;
      this.applyResult(result);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Metrics go back to their queue on any failure, including a send the circuit breaker refused
   * (`attempted: false`), and are not even tried when the errors of the same flush just failed:
   * the backend is down, and a metrics request must not add to its failures.
   */
  private async sendMetrics(metrics: HostMetrics[], backendDown: boolean): Promise<void> {
    const queue = this.options.metrics!;
    if (backendDown) {
      queue.restore(metrics);
      return;
    }
    try {
      const client = this.options.metricsHttpClient ?? this.options.httpClient;
      const result = await client.send(
        encodeEnvelope(buildMetricsEnvelope(metrics, AGENT_VERSION)),
      );
      if (!result.attempted) queue.restore(metrics);
      else this.applyResult(result);
    } catch {
      queue.restore(metrics);
    }
  }

  /** Everything held for the backend, as bounded request bodies, taken off the pending lists. */
  private takePendingPayloads(): Buffer[] {
    if (
      this.pendingFolds.length === 0 &&
      this.pendingRoutes.length === 0 &&
      this.pendingExemplars.length === 0 &&
      this.pendingLogs.length === 0 &&
      this.droppedLogs === 0
    ) {
      return [];
    }

    const foldPriorityByFingerprint = new Map<string, Priority>();
    for (const { priority, payload } of this.pendingFolds) {
      const current = foldPriorityByFingerprint.get(payload.fingerprint);
      if (current === undefined || priority > current) {
        foldPriorityByFingerprint.set(payload.fingerprint, priority);
      }
    }

    const merged = mergeFoldDeltas(this.pendingFolds.map((f) => f.payload));

    // Report shed log lines upstream in the same drop-counter channel the SDK uses.
    const meta = [...this.pendingMeta];
    if (this.droppedLogs > 0) {
      meta.push({
        droppedBufferFull: this.droppedLogs,
        droppedQuota: 0,
        sampledOut: 0,
        bufferHighWaterBytes: 0,
        selfCpuPct: 0,
        configVersion: 0,
      });
    }

    // Bound every outbound POST: the backend rejects an over-limit body whole (413). The error
    // path (folds/exemplars/meta) rides in the first envelope with the first batch of logs.
    const [firstLogs = [], ...remainingLogBatches] = splitIntoBatches(
      this.pendingLogs,
      this.options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES,
    );

    const payloads: Buffer[] = [
      encodeEnvelope(
        buildOutgoingEnvelope({
          mergedFolds: merged,
          foldPriorityByFingerprint,
          exemplars: this.pendingExemplars,
          meta,
          agentVersion: AGENT_VERSION,
          logs: firstLogs,
          routes: mergeRouteDeltas(this.pendingRoutes),
        }),
      ),
      ...remainingLogBatches.map((batch) =>
        encodeEnvelope(
          buildOutgoingEnvelope({
            mergedFolds: [],
            foldPriorityByFingerprint: new Map(),
            exemplars: [],
            meta: [],
            agentVersion: AGENT_VERSION,
            logs: batch,
          }),
        ),
      ),
    ];

    this.pendingFolds = [];
    this.pendingExemplars = [];
    this.pendingMeta = [];
    this.pendingRoutes = [];
    this.pendingLogs = [];
    this.pendingLogBytes = 0;
    this.droppedLogs = 0;
    return payloads;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}
