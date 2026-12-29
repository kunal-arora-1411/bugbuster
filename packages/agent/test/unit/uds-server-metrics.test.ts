import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decodeEnvelopeItems,
  encodeEnvelope,
  type Envelope,
  type EnvelopeItem,
  type HostMetrics,
} from "@bugbusterhq/types";
import { CircuitBreaker } from "../../src/circuit-breaker.js";
import { AgentHttpClient } from "../../src/http-client.js";
import { DiskSpool } from "../../src/spool.js";
import { UdsServer, type MetricsQueue } from "../../src/uds-server.js";

function freshSocketPath(): string {
  const id = `bugbuster-metrics-${process.pid}-${Math.random().toString(36).slice(2)}`;
  return platform === "win32" ? `\\\\.\\pipe\\${id}` : join(tmpdir(), `${id}.sock`);
}

const g = (v: number) => ({ min: v, avg: v, max: v });

function summary(minute: number): HostMetrics {
  const start = Date.parse("2026-12-29T10:00:00.000Z") + minute * 60_000;
  return {
    host: "web-1",
    windowStart: new Date(start).toISOString(),
    windowEnd: new Date(start + 60_000).toISOString(),
    samples: 4,
    uptimeSeconds: 100,
    cpu: { cores: 2, usagePct: g(10), load1: g(0.1), load5: g(0.1), load15: g(0.1) },
    memory: { totalBytes: 8e9, availableBytes: g(4e9) },
    disks: [],
    agent: { queuedItems: g(0), spoolBytes: g(0), droppedItems: 0 },
  };
}

/** A queue like HostMetricsCollector's, without the machine. */
class FakeQueue implements MetricsQueue {
  items: HostMetrics[] = [];
  stopped = false;
  take(): HostMetrics[] {
    const out = this.items;
    this.items = [];
    return out;
  }
  restore(items: readonly HostMetrics[]): void {
    this.items = [...items, ...this.items];
  }
  stop(): void {
    this.stopped = true;
  }
}

const foldEnvelope: Envelope = {
  sentAt: new Date().toISOString(),
  sdkVersion: "0.0.0",
  items: [
    {
      type: "fold",
      priority: 9,
      payload: {
        fingerprint: "fp_a",
        windowStart: new Date(0).toISOString(),
        windowEnd: new Date().toISOString(),
        count: 1,
        userIds: [],
        endpointCounts: {},
        durationSamplesMs: [],
        exemplars: [],
      },
    },
  ],
};

function sendOverUds(socketPath: string, envelope: Envelope): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath, () => socket.end(encodeEnvelope(envelope)));
    socket.on("close", () => resolve());
    socket.on("error", reject);
  });
}

let httpServer: Server;
let port: number;
let requests: EnvelopeItem[][];
let status: number;

beforeEach(async () => {
  requests = [];
  status = 202;
  httpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requests.push(decodeEnvelopeItems(zstdDecompressSync(Buffer.concat(chunks))));
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  port = (httpServer.address() as { port: number }).port;
});

afterEach(async () => {
  httpServer.closeAllConnections();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

function agent(metrics: MetricsQueue | undefined, breaker?: CircuitBreaker) {
  return new UdsServer({
    socketPath: freshSocketPath(),
    httpClient: new AgentHttpClient({
      url: `http://127.0.0.1:${port}/ingest`,
      apiKey: "k",
      maxRetries: 0,
      circuitBreaker: breaker,
    }),
    flushIntervalMs: 60_000,
    metrics,
  });
}

const types = (items: EnvelopeItem[]) => items.map((i) => i.type);

describe("UdsServer — host metrics", () => {
  it("sends metrics from an idle host: a flush with nothing else still goes out", async () => {
    const queue = new FakeQueue();
    queue.items = [summary(0), summary(1)];
    const server = agent(queue);
    await server.start();
    try {
      await server.flush();
      expect(requests).toHaveLength(1);
      expect(requests[0]!.map((i) => [i.type, i.priority])).toEqual([
        ["metric", 0],
        ["metric", 0],
      ]);
      expect(queue.items).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it("sends errors first, in a request without metrics, then the metrics in their own", async () => {
    const queue = new FakeQueue();
    queue.items = [summary(0)];
    const server = agent(queue);
    await server.start();
    try {
      await sendOverUds(server.socketPath, foldEnvelope);
      expect(server.queuedItems).toBe(1);
      await server.flush();
      expect(server.queuedItems).toBe(0);
      expect(requests.map(types)).toEqual([["fold", "meta"], ["metric"]]);
    } finally {
      await server.stop();
    }
  });

  it("with the backend down, keeps the metrics for later and does not even try them", async () => {
    status = 503;
    const queue = new FakeQueue();
    queue.items = [summary(0)];
    const server = agent(queue);
    await server.start();
    try {
      await sendOverUds(server.socketPath, foldEnvelope);
      await server.flush();
      expect(requests.map(types)).toEqual([["fold", "meta"]]); // no metrics request
      expect(queue.items).toEqual([summary(0)]);
      // No spool configured: the error batch is lost, and counted for the health report.
      expect(server.droppedItems).toBe(2);

      status = 202;
      await server.flush();
      expect(requests.map(types)).toEqual([["fold", "meta"], ["metric"]]);
      expect(queue.items).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it("keeps the metrics when their own request fails", async () => {
    status = 500;
    const queue = new FakeQueue();
    queue.items = [summary(0)];
    const server = agent(queue);
    await server.start();
    try {
      await server.flush();
      expect(requests.map(types)).toEqual([["metric"]]);
      expect(queue.items).toEqual([summary(0)]);
    } finally {
      status = 202;
      await server.stop();
    }
  });

  it("treats a send the circuit breaker refused as a failure, not as sent", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 60_000 });
    breaker.onFailure(); // open: every send is refused without a request
    const queue = new FakeQueue();
    queue.items = [summary(0)];
    const server = agent(queue, breaker);
    await server.start();
    try {
      await server.flush();
      expect(requests).toEqual([]);
      expect(queue.items).toEqual([summary(0)]);
    } finally {
      await server.stop();
    }
  });

  it("stops the metrics source on stop(), then sends what it holds", async () => {
    const queue = new FakeQueue();
    queue.items = [summary(0)];
    const server = agent(queue);
    await server.start();
    await server.stop();
    expect(queue.stopped).toBe(true);
    expect(requests.map(types)).toEqual([["metric"]]);
  });

  it("a quiet host's failing metrics never open the breaker that guards errors", async () => {
    // The sequence from the review: backend down, six flushes with only metrics, then an error,
    // then the backend comes back. The error must be spooled and then delivered.
    status = 503;
    const clock = () => 0; // never past the cooldown: an open breaker stays open
    const errorBreaker = new CircuitBreaker({
      failureThreshold: 5,
      cooldownMs: 30_000,
      now: clock,
    });
    const metricsBreaker = new CircuitBreaker({
      failureThreshold: 5,
      cooldownMs: 30_000,
      now: clock,
    });
    const client = (breaker: CircuitBreaker) =>
      new AgentHttpClient({
        url: `http://127.0.0.1:${port}/ingest`,
        apiKey: "k",
        maxRetries: 0,
        circuitBreaker: breaker,
      });
    const dir = await mkdtemp(join(tmpdir(), "bb-metrics-breaker-"));
    const spool = new DiskSpool({ dir, maxBytes: 1 << 20, ttlMs: 60_000 });
    const queue = new FakeQueue();
    const server = new UdsServer({
      socketPath: freshSocketPath(),
      httpClient: client(errorBreaker),
      metricsHttpClient: client(metricsBreaker),
      spool,
      flushIntervalMs: 60_000,
      metrics: queue,
    });
    await server.start();
    try {
      for (let minute = 0; minute < 6; minute++) {
        queue.items.push(summary(minute));
        await server.flush();
      }
      expect(metricsBreaker.getState()).toBe("open");
      expect(errorBreaker.getState()).toBe("closed");

      await sendOverUds(server.socketPath, foldEnvelope);
      await server.flush();
      expect(await spool.sizeBytes()).toBeGreaterThan(0); // tried, failed, and kept

      status = 202;
      requests = [];
      await server.flush();
      expect(requests.flatMap(types)).toContain("fold");
      expect(await spool.sizeBytes()).toBe(0);
      expect(server.droppedItems).toBe(0);
    } finally {
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("without metrics, an empty flush still sends nothing (unchanged)", async () => {
    const server = agent(undefined);
    await server.start();
    try {
      await server.flush();
      expect(requests).toEqual([]);
    } finally {
      await server.stop();
    }
  });
});
