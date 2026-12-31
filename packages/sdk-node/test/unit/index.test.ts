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

  it("records init() release on issues unless overridden per call, and omits it when neither is set", async () => {
    const capturePayloads = async (
      initRelease: string | undefined,
      callRelease: string | undefined,
    ) => {
      const received: Array<{ type: string; payload: { release?: string } }> = [];
      const localServer = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          for (const line of Buffer.concat(chunks).toString("utf8").trim().split("\n")) {
            if (line) {
              received.push(JSON.parse(line) as { type: string; payload: { release?: string } });
            }
          }
          res.writeHead(202).end();
        });
      });
      await new Promise<void>((resolve) => localServer.listen(0, "127.0.0.1", resolve));
      const localPort = (localServer.address() as { port: number }).port;
      try {
        const client = init({
          project: "test-app",
          apiKey: "sk_test",
          backendUrl: `http://127.0.0.1:${localPort}/ingest`,
          agentSocketPath: "/nonexistent/bugbuster.sock",
          flushMaxDelayMs: 60_000,
          ...(initRelease !== undefined ? { release: initRelease } : {}),
        });
        client.captureException(
          new Error(`boom-${initRelease ?? "none"}-${callRelease ?? "none"}`),
          callRelease !== undefined ? { release: callRelease } : undefined,
        );
        await client.shutdown();
      } finally {
        await new Promise<void>((resolve) => localServer.close(() => resolve()));
      }
      return received;
    };

    // 1. init() release is recorded when captureException omits release
    const fromInit = await capturePayloads("1.4.2", undefined);
    const foldInit = fromInit.find((item) => item.type === "fold");
    expect(foldInit?.payload.release).toBe("1.4.2");

    // 2. per-call release still wins over init() release
    const fromCall = await capturePayloads("1.4.2", "2.0.0");
    const foldCall = fromCall.find((item) => item.type === "fold");
    expect(foldCall?.payload.release).toBe("2.0.0");

    // 3. neither set -> no release recorded (not "0.0.0")
    const fromNeither = await capturePayloads(undefined, undefined);
    const foldNeither = fromNeither.find((item) => item.type === "fold");
    expect(foldNeither?.payload.release).toBeUndefined();
  });
});
