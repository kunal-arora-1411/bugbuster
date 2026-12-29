import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeEnvelope, type Envelope } from "@bugbusterhq/types";
import { CircuitBreaker } from "../../src/circuit-breaker.js";
import { AgentHttpClient } from "../../src/http-client.js";
import { DiskSpool } from "../../src/spool.js";
import { UdsServer } from "../../src/uds-server.js";

function freshSocketPath(): string {
  const id = `bugbuster-spool-${process.pid}-${Math.random().toString(36).slice(2)}`;
  return platform === "win32" ? `\\\\.\\pipe\\${id}` : join(tmpdir(), `${id}.sock`);
}

function fold(fingerprint: string): Envelope {
  return {
    sentAt: new Date().toISOString(),
    sdkVersion: "0.0.0",
    items: [
      {
        type: "fold",
        priority: 9,
        payload: {
          fingerprint,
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
}

function sendOverUds(socketPath: string, envelope: Envelope): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath, () => socket.end(encodeEnvelope(envelope)));
    socket.on("close", () => resolve());
    socket.on("error", reject);
  });
}

let httpServer: Server;
let port: number;
let received: number;
let dir: string;

beforeEach(async () => {
  received = 0;
  httpServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      received++;
      res.writeHead(202).end();
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  port = (httpServer.address() as { port: number }).port;
  dir = await mkdtemp(join(tmpdir(), "bb-spool-breaker-"));
});

afterEach(async () => {
  httpServer.closeAllConnections();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

describe("UdsServer — the disk spool while the circuit breaker is open", () => {
  it("spools a batch the breaker refused, and sends it once the backend is back", async () => {
    let now = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 1000, now: () => now });
    breaker.onFailure(); // the backend has been failing: open
    const spool = new DiskSpool({ dir, maxBytes: 1 << 20, ttlMs: 60_000 });
    const server = new UdsServer({
      socketPath: freshSocketPath(),
      httpClient: new AgentHttpClient({
        url: `http://127.0.0.1:${port}/ingest`,
        apiKey: "k",
        maxRetries: 0,
        circuitBreaker: breaker,
      }),
      spool,
      flushIntervalMs: 60_000,
    });
    await server.start();
    try {
      await sendOverUds(server.socketPath, fold("fp_during_outage"));
      await server.flush();
      expect(received).toBe(0); // refused without a request
      expect(await spool.sizeBytes()).toBeGreaterThan(0); // ...and kept, not lost

      // Still open: replaying the spool must not empty it either.
      await server.flush();
      expect(received).toBe(0);
      expect(await spool.sizeBytes()).toBeGreaterThan(0);

      now += 2000; // cooldown over: the next send is the half-open probe
      await server.flush();
      expect(received).toBe(1);
      expect(await spool.sizeBytes()).toBe(0);
    } finally {
      await server.stop();
    }
  });

  it("counts a refused batch as dropped when there is no spool to keep it", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 60_000 });
    breaker.onFailure();
    const server = new UdsServer({
      socketPath: freshSocketPath(),
      httpClient: new AgentHttpClient({
        url: `http://127.0.0.1:${port}/ingest`,
        apiKey: "k",
        circuitBreaker: breaker,
      }),
      flushIntervalMs: 60_000,
    });
    await server.start();
    try {
      await sendOverUds(server.socketPath, fold("fp_lost"));
      await server.flush();
      expect(received).toBe(0);
      expect(server.droppedItems).toBe(2); // the fold and its meta item
    } finally {
      await server.stop();
    }
  });
});
