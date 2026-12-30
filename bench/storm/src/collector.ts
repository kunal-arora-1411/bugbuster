import { createServer, type Server } from "node:http";
import { brotliDecompressSync, gunzipSync, gzipSync, zstdDecompressSync } from "node:zlib";
import { decodeEnvelopeItems } from "@bugbusterhq/types";

/**
 * Stands in for every backend: a BugBuster `/ingest`, an OTLP/HTTP `/v1/traces` and a Sentry
 * `/api/<project>/envelope/` endpoint on one local server, so no SDK has a network advantage. It
 * counts what arrives — bytes as sent, bytes once decompressed, and the same bytes gzipped here, so
 * every row can be compared at the same compression — and decodes what it can to count records.
 */
export interface CollectorStats {
  requests: number;
  /** Bytes of request bodies exactly as sent (compressed when the sender compressed). */
  wireBytes: number;
  /** Bytes once decompressed: what the sender serialized. */
  rawBytes: number;
  /** Each body gzipped here (level 6): the size at equal compression for every SDK. */
  gzipBytes: number;
  // BugBuster
  folds: number;
  exemplars: number;
  /** Example events a real backend would store: at most 6 per issue (ingest-pipeline.md §4.1). */
  exemplarsStored: number;
  /** Errors the received fold records account for (the sum of their counts). */
  eventsAccounted: number;
  /**
   * Errors and log lines the SDK reported dropping (its drop counters: buffer full + sampled out +
   * quota). The counters do not say which of the two a drop was.
   */
  bugbusterDropped: number;
  fingerprints: Set<string>;
  /** Log lines received (each is its own record: logs are never folded). */
  logs: number;
  /** Grouped request-log records received (one per route per window), and the requests they count. */
  routes: number;
  routeRequests: number;
  // OpenTelemetry (counted only for OTLP/JSON; protobuf bodies are measured, not decoded)
  spans: number;
  // Sentry (envelope items)
  /** Error events received. */
  sentryErrors: number;
  /** Traced requests received: transactions (sentry-sdk 2) or span items (3), by item count. */
  sentryTransactions: number;
  /** Session records received (Sentry counts requests in per-minute session aggregates). */
  sentrySessions: number;
  /** What the SDK reported discarding in its client reports (queue full, rate limited, ...). */
  sentryDiscardedErrors: number;
  sentryDiscardedTransactions: number;
}

const MAX_EXEMPLARS_PER_ISSUE = 6;

function emptyStats(): CollectorStats {
  return {
    requests: 0,
    wireBytes: 0,
    rawBytes: 0,
    gzipBytes: 0,
    folds: 0,
    exemplars: 0,
    exemplarsStored: 0,
    eventsAccounted: 0,
    bugbusterDropped: 0,
    fingerprints: new Set(),
    logs: 0,
    routes: 0,
    routeRequests: 0,
    spans: 0,
    sentryErrors: 0,
    sentryTransactions: 0,
    sentrySessions: 0,
    sentryDiscardedErrors: 0,
    sentryDiscardedTransactions: 0,
  };
}

export class Collector {
  private server: Server;
  private stats = emptyStats();
  private exemplarsPerIssue = new Map<string, number>();
  url = "";

  constructor() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const wire = Buffer.concat(chunks);
        let raw = wire;
        const encoding = req.headers["content-encoding"];
        if (encoding === "zstd") raw = zstdDecompressSync(wire);
        else if (encoding === "gzip") raw = gunzipSync(wire);
        else if (encoding === "br") raw = brotliDecompressSync(wire);

        this.stats.requests++;
        this.stats.wireBytes += wire.length;
        this.stats.rawBytes += raw.length;
        this.stats.gzipBytes += gzipSync(raw).length;

        if (req.url?.startsWith("/ingest")) {
          this.countBugBuster(raw);
          // As a current backend does: SDKs may then send the service once per batch.
          res.writeHead(202, { "X-BB-Capabilities": "service-items" }).end();
        } else if (req.url?.startsWith("/v1/traces")) {
          if (String(req.headers["content-type"]).includes("json")) this.countOtlpJson(raw);
          res.writeHead(200, { "content-type": String(req.headers["content-type"]) }).end();
        } else if (/^\/api\/[^/]+\/envelope\/?/.test(req.url ?? "")) {
          this.countSentry(raw);
          res.writeHead(200, { "content-type": "application/json" }).end("{}");
        } else {
          res.writeHead(404).end();
        }
      });
    });
  }

  private countBugBuster(raw: Buffer): void {
    for (const item of decodeEnvelopeItems(raw)) {
      if (item.type === "fold") {
        this.stats.folds++;
        this.stats.eventsAccounted += item.payload.count;
        this.stats.fingerprints.add(item.payload.fingerprint);
      } else if (item.type === "exemplar") {
        this.stats.exemplars++;
        const fp = item.payload.fingerprint;
        const kept = this.exemplarsPerIssue.get(fp) ?? 0;
        if (kept < MAX_EXEMPLARS_PER_ISSUE) {
          this.exemplarsPerIssue.set(fp, kept + 1);
          this.stats.exemplarsStored++;
        }
      } else if (item.type === "log") {
        this.stats.logs++;
      } else if (item.type === "route") {
        this.stats.routes++;
        this.stats.routeRequests += item.payload.count;
      } else if (item.type === "meta") {
        const m = item.payload;
        this.stats.bugbusterDropped += m.droppedBufferFull + m.droppedQuota + m.sampledOut;
      }
    }
  }

  /**
   * A Sentry envelope: a header line, then for each item a header line and its payload, which is
   * `length` bytes when the header says so, otherwise up to the next newline.
   */
  private countSentry(raw: Buffer): void {
    let at = raw.indexOf(0x0a);
    if (at < 0) return;
    at++;
    while (at < raw.length) {
      const headerEnd = raw.indexOf(0x0a, at);
      const headerText = raw.subarray(at, headerEnd < 0 ? raw.length : headerEnd).toString("utf8");
      if (headerText.trim() === "") {
        at = headerEnd < 0 ? raw.length : headerEnd + 1;
        continue;
      }
      let header: { type?: string; length?: number };
      try {
        header = JSON.parse(headerText) as typeof header;
      } catch {
        return; // not ours to judge; bytes are still counted
      }
      const start = headerEnd < 0 ? raw.length : headerEnd + 1;
      let end: number;
      if (typeof header.length === "number") end = start + header.length;
      else {
        const nl = raw.indexOf(0x0a, start);
        end = nl < 0 ? raw.length : nl;
      }
      const payload = raw.subarray(start, end);
      at = end + 1;
      if (header.type === "event") this.stats.sentryErrors++;
      else if (header.type === "transaction") this.stats.sentryTransactions++;
      else if (header.type === "span") {
        this.stats.sentryTransactions += (header as { item_count?: number }).item_count ?? 1;
      } else if (header.type === "session") this.stats.sentrySessions++;
      else if (header.type === "sessions") {
        try {
          const body = JSON.parse(payload.toString("utf8")) as { aggregates?: unknown[] };
          this.stats.sentrySessions += body.aggregates?.length ?? 0;
        } catch {
          // counted as bytes only
        }
      } else if (header.type === "client_report") {
        try {
          const body = JSON.parse(payload.toString("utf8")) as {
            discarded_events?: { category: string; quantity: number }[];
          };
          for (const d of body.discarded_events ?? []) {
            if (d.category === "error") this.stats.sentryDiscardedErrors += d.quantity;
            else if (d.category === "transaction" || d.category === "span") {
              this.stats.sentryDiscardedTransactions += d.quantity;
            }
          }
        } catch {
          // counted as bytes only
        }
      }
    }
  }

  private countOtlpJson(raw: Buffer): void {
    try {
      const body = JSON.parse(raw.toString("utf8")) as {
        resourceSpans?: { scopeSpans?: { spans?: unknown[] }[] }[];
      };
      for (const rs of body.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) this.stats.spans += ss.spans?.length ?? 0;
      }
    } catch {
      // not ours to judge; bytes are still counted
    }
  }

  /** Listens on `port` (0: any free one) at `host`; bench/docker listens on 0.0.0.0. */
  async start(port = 0, host = "127.0.0.1"): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(port, host, resolve));
    const address = this.server.address() as { port: number };
    this.url = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${address.port}`;
  }

  /** Returns everything counted since the last call, and starts counting afresh. */
  take(): CollectorStats {
    const s = this.stats;
    this.stats = emptyStats();
    this.exemplarsPerIssue.clear();
    return s;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}
