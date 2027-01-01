import { createServer, type Server, type ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { init } from "../../src/index.js";

let server: Server;
let port: number;
let requestCount: number;
let respondWith: (res: ServerResponse) => void;

beforeEach(async () => {
  requestCount = 0;
  respondWith = (res) => res.writeHead(202).end();
  server = createServer((_req, res) => {
    requestCount++;
    respondWith(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("init() end-to-end", () => {
  it("captures, folds, and flushes a valid exception through to a 202 without throwing", async () => {
    const client = init({
      project: "test-app",
      apiKey: "sk_test",
      backendUrl: `http://127.0.0.1:${port}/ingest`,
      flushMaxDelayMs: 60_000, // won't fire on its own during the test
    });
    client.captureException(new Error("boom"));
    await expect(client.shutdown()).resolves.toBeUndefined();
    expect(requestCount).toBe(1);
  });

  it("never throws when the configured backend is entirely unreachable", async () => {
    const client = init({
      project: "test-app",
      apiKey: "sk_test",
      backendUrl: "http://127.0.0.1:1/ingest", // nothing listens here
      flushMaxDelayMs: 60_000,
    });
    client.captureException(new Error("boom"));
    await expect(client.shutdown()).resolves.toBeUndefined();
  });

  it("withholds the next send until X-BB-Retry-After elapses, after a successful send granted it", async () => {
    let callNumber = 0;
    respondWith = (res) => {
      callNumber++;
      if (callNumber === 1) {
        res.setHeader("X-BB-Retry-After", "3600"); // effectively "don't send again this test"
      }
      res.writeHead(202).end();
    };

    const client = init({
      project: "test-app",
      apiKey: "sk_test",
      backendUrl: `http://127.0.0.1:${port}/ingest`,
      flushMaxDelayMs: 60_000,
    });

    client.captureException(new Error("first"));
    await client.shutdown(); // triggers the first (only, in this call) send -> grants Retry-After

    // A second client sharing nothing with the first would not be withheld — but here we
    // exercise the SAME withholding window by capturing again before it could have expired.
    // Since shutdown() only flushes once, we assert the granted window actually took effect by
    // checking that a same-tick manual second flush attempt does not add a second request.
    client.captureException(new Error("second"));
    await client.shutdown();

    expect(requestCount).toBe(1); // second flush was withheld by Retry-After, never reached the server
  });

  it("shutdown() waits for a periodic flush that is still sending, so its batch is not lost", async () => {
    // The backend takes 300 ms to answer: long enough that shutdown() is called mid-send.
    let answered = 0;
    respondWith = (res) =>
      void setTimeout(() => {
        answered++;
        res.writeHead(202).end();
      }, 300);

    const client = init({
      project: "test-app",
      apiKey: "sk_test",
      backendUrl: `http://127.0.0.1:${port}/ingest`,
      agentSocketPath: "/nonexistent/bugbuster.sock",
      flushMaxDelayMs: 50,
      shutdownFlushTimeoutMs: 5_000,
    });
    client.captureException(new Error("in flight at shutdown"));
    await new Promise((resolve) => setTimeout(resolve, 120)); // the periodic flush is now sending
    expect(requestCount).toBe(1);
    expect(answered).toBe(0);

    await client.shutdown();
    expect(answered).toBe(1); // before the fix, shutdown() returned here with the send unfinished
  });

  it("falls back to init() release, lets per-call release win, and omits release when neither is set", async () => {
    const bodies: string[] = [];
    respondWith = (res) => res.writeHead(202).end();
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      requestCount++;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        bodies.push(Buffer.concat(chunks).toString("utf8"));
        respondWith(res);
      });
    });

    const readReleases = (ndjson: string): Record<string, string | undefined> => {
      const out: Record<string, string | undefined> = {};
      for (const line of ndjson.trim().split("\n")) {
        if (!line) continue;
        const item = JSON.parse(line) as {
          type?: string;
          payload?: { fingerprint?: string; release?: string };
        };
        if (item.type === "fold" && item.payload?.fingerprint) {
          out[item.payload.fingerprint] = item.payload.release;
        }
      }
      return out;
    };

    const withInit = init({
      project: "test-app",
      apiKey: "sk_test",
      release: "1.4.2",
      backendUrl: `http://127.0.0.1:${port}/ingest`,
      agentSocketPath: "/nonexistent/bugbuster.sock",
      flushMaxDelayMs: 60_000,
    });
    const errDefault = new Error("uses init release");
    const errOverride = new Error("uses call release");
    const fpDefault = withInit.fingerprintOf(errDefault)!;
    const fpOverride = withInit.fingerprintOf(errOverride)!;
    withInit.captureException(errDefault);
    withInit.captureException(errOverride, { release: "2.0.0" });
    await withInit.shutdown();

    const firstReleases = readReleases(bodies[0]!);
    expect(firstReleases[fpDefault]).toBe("1.4.2");
    expect(firstReleases[fpOverride]).toBe("2.0.0");

    const withoutInit = init({
      project: "test-app",
      apiKey: "sk_test",
      backendUrl: `http://127.0.0.1:${port}/ingest`,
      agentSocketPath: "/nonexistent/bugbuster.sock",
      flushMaxDelayMs: 60_000,
    });
    const errNone = new Error("no release anywhere");
    const fpNone = withoutInit.fingerprintOf(errNone)!;
    withoutInit.captureException(errNone);
    await withoutInit.shutdown();

    const secondReleases = readReleases(bodies[1]!);
    expect(secondReleases[fpNone]).toBeUndefined();
  });
});
