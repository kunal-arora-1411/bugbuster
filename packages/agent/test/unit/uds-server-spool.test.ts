import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { readdirSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import { zstdDecompressSync } from "node:zlib";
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
/** What each request carried, and how many batches were on disk when it arrived. */
let requests: { body: string; onDisk: number }[];
let status: number;
let dir: string;

beforeEach(async () => {
  received = 0;
  requests = [];
  status = 202;
  httpServer = createServer((req, res) => {
    const onDisk = readdirSync(dir).length;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received++;
      requests.push({ body: zstdDecompressSync(Buffer.concat(chunks)).toString("utf8"), onDisk });
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  port = (httpServer.address() as { port: number }).port;
  dir = await mkdtemp(join(tmpdir(), "bb-spool-breaker-"));
});

/** A spool clock a millisecond further on each reading, so batches written together keep order. */
function writeClock(): () => number {
  let t = Date.now();
  return () => t++;
}

/** Each spooled file with its modification time: unchanged means not deleted and rewritten. */
async function spoolFiles(): Promise<string[]> {
  const files = readdirSync(dir).sort();
  return Promise.all(files.map(async (f) => `${f}@${(await stat(join(dir, f))).mtimeMs}`));
}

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

  it("leaves the spool untouched while the breaker is open, and stops when it opens partway", async () => {
    let now = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 1000, now: () => now });
    const spool = new DiskSpool({ dir, maxBytes: 1 << 20, ttlMs: 60_000, now: writeClock() });
    for (const name of ["a", "b", "c", "d"]) await spool.write(Buffer.from(`${name}\n`));
    const before = await spoolFiles();
    status = 503; // the backend is down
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
      await server.flush();
      // Two failures open the breaker; the other two batches are not even tried.
      expect(received).toBe(2);
      expect(breaker.getState()).toBe("open");
      expect(await spoolFiles()).toEqual(before); // nothing deleted or rewritten

      await server.flush(); // still open: the spool is not touched at all
      expect(received).toBe(2);
      expect(await spoolFiles()).toEqual(before);

      status = 202;
      now += 2000; // cooldown over: the replay is the half-open probe, then the rest
      await server.flush();
      expect(requests.slice(2).map((r) => r.body)).toEqual(["a\n", "b\n", "c\n", "d\n"]);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it("keeps every batch on disk until the backend has accepted it", async () => {
    const spool = new DiskSpool({ dir, maxBytes: 1 << 20, ttlMs: 60_000, now: writeClock() });
    for (const name of ["a", "b", "c"]) await spool.write(Buffer.from(`${name}\n`));
    const server = new UdsServer({
      socketPath: freshSocketPath(),
      httpClient: new AgentHttpClient({
        url: `http://127.0.0.1:${port}/ingest`,
        apiKey: "k",
        maxRetries: 0,
      }),
      spool,
      flushIntervalMs: 60_000,
    });
    await server.start();
    try {
      await server.flush();
      // An Agent stopped during this replay would still have every batch not yet delivered.
      expect(requests).toEqual([
        { body: "a\n", onDisk: 3 },
        { body: "b\n", onDisk: 2 },
        { body: "c\n", onDisk: 1 },
      ]);
      expect(readdirSync(dir)).toEqual([]);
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
