/* global console */
/**
 * The stand-in backend, in its own container: bench/storm's collector on port 7100 (where the
 * SDKs, the Agent and OpenTelemetry send), and its counts on port 7101 (`GET /take`: everything
 * counted since the last take). It always runs the current build: it is part of the benchmark,
 * not of the code under test.
 */
import http from "node:http";
import { Collector } from "/opt/v/now/bench/storm/dist/collector.js";

const collector = new Collector();
await collector.start(7100, "0.0.0.0");

http
  .createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/take") return res.writeHead(404).end();
    const { fingerprints, ...counts } = collector.take();
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ ...counts, fingerprints: fingerprints.size }));
  })
  .listen(7101, "0.0.0.0", () => console.log("collector on 7100, counts on 7101"));
