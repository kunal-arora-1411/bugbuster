/* global process, console, performance, setInterval, setTimeout */
/**
 * The example service: a small orders API that does a little real work per request and fails a
 * set share of them. run.mjs runs it without telemetry, with BugBuster (direct or through a local
 * Agent) and with OpenTelemetry, so the only difference between the runs is the telemetry.
 *
 *   node service.mjs <mode> <collectorUrl> <agentSocket> <failEvery> <kinds>
 *
 * mode:      none | otel | bugbuster | bugbuster-agent, each BugBuster mode optionally with
 *            "-logs" (a log line per request, `logRequests: true`) and "-keepall" (a log buffer
 *            big enough to keep every line): bugbuster-logs, bugbuster-agent-logs,
 *            bugbuster-logs-keepall; or "-grouped" (request logs grouped per route,
 *            `logRequests: { group: true }`): bugbuster-grouped, bugbuster-agent-grouped
 * failEvery: 0 = no request fails, 10 = every 10th fails, 1 = every request fails
 * kinds:     how many different errors the failures are spread over
 *
 * Prints {"port": n} once listening. Control routes (not counted as load):
 *   /__reset     start measuring
 *   /__shutdown  the SDK's shutdown (its final flush), timed; replies with everything measured
 *                since /__reset, final flush included, then exits
 */
import http from "node:http";
import { pathToFileURL } from "node:url";
import { monitorEventLoopDelay } from "node:perf_hooks";

const [mode = "none", collectorUrl = "", agentSocket = "", failEveryArg = "0", kindsArg = "1"] =
  process.argv.slice(2);
const failEvery = Number(failEveryArg);
const kinds = Math.max(1, Number(kindsArg));

let client;
let bb;
let otel;
if (mode.startsWith("bugbuster")) {
  // BENCH_SDK: another build of the SDK to test (bench/docker runs the starting code and the
  // current code side by side); by default, this repo's.
  const sdk = await import(
    process.env.BENCH_SDK
      ? pathToFileURL(process.env.BENCH_SDK).href
      : "../../packages/sdk-node/dist/index.js"
  );
  client = sdk.init({
    project: "orders-api",
    apiKey: "sk_bench",
    environment: "bench",
    backendUrl: `${collectorUrl}/ingest`,
    agentSocketPath: mode.includes("agent") ? agentSocket : "/nonexistent/bugbuster.sock",
    // -keepall: room for every line of the run (the default is 4 MB, about 5,400 lines).
    ...(mode.includes("keepall") ? { logBufferBytes: 256 * 2 ** 20 } : {}),
  });
  // The same middleware an Express app mounts: trace context per request, a recorded error for
  // any 5xx nothing else reported, and with -logs an access-log line for every request.
  bb = sdk.createExpressIntegration(client, {
    logRequests: mode.includes("grouped") ? { group: true } : mode.includes("logs"),
  });
}
if (mode === "otel") otel = await setUpOpenTelemetry();

/**
 * OpenTelemetry as a service usually runs it: a server span for every request, made active for
 * the request (AsyncLocalStorage, as the HTTP instrumentation does), the error recorded on it with
 * recordException and status ERROR, and spans exported in batches over OTLP/protobuf by the
 * BatchSpanProcessor, every setting at its default. Written out by hand to match what
 * @opentelemetry/instrumentation-http does per request, without its other features.
 */
async function setUpOpenTelemetry() {
  const { context, trace, SpanKind, SpanStatusCode } = await import("@opentelemetry/api");
  const { AsyncLocalStorageContextManager } = await import("@opentelemetry/context-async-hooks");
  const { TracerProvider, BatchSpanProcessor } = await import("@opentelemetry/sdk-trace");
  const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-proto");
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

  // Counts what the exporter manages to send, so drops are measured rather than assumed.
  const exporter = new OTLPTraceExporter({ url: `${collectorUrl}/v1/traces` });
  const counts = { ended: 0, exported: 0, errorsExported: 0 };
  const counting = Object.create(exporter);
  counting.export = (spans, done) =>
    exporter.export(spans, (result) => {
      if (result.code === 0) {
        counts.exported += spans.length;
        counts.errorsExported += spans.filter(
          (sp) => sp.status.code === SpanStatusCode.ERROR,
        ).length;
      }
      done(result);
    });
  const provider = new TracerProvider({
    spanProcessors: [new BatchSpanProcessor({ exporter: counting })],
  });
  const tracer = provider.getTracer("orders-api", "1.0.0");

  return {
    counts,
    handle(req, res, next) {
      const span = tracer.startSpan("GET /orders/:id", {
        kind: SpanKind.SERVER,
        attributes: {
          "http.request.method": req.method,
          "url.path": req.url,
          "url.scheme": "http",
          "http.route": "/orders/:id",
          "server.address": "127.0.0.1",
          "network.peer.address": req.socket.remoteAddress,
          "user_agent.original": req.headers["user-agent"] ?? "",
        },
      });
      res.once("finish", () => {
        span.setAttribute("http.response.status_code", res.statusCode);
        if (res.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
        counts.ended++;
      });
      context.with(trace.setSpan(context.active(), span), next);
    },
    recordError(error) {
      const span = trace.getActiveSpan();
      span?.recordException(error);
      span?.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
    },
    async shutdown() {
      await provider.forceFlush();
      await provider.shutdown();
    },
  };
}

// --- The app's own work: what every mode pays. ---------------------------------------------

function priceOrder(n) {
  const items = [];
  for (let i = 0; i < 12; i++) {
    items.push({ sku: `sku_${(n * 7 + i) % 997}`, qty: 1 + ((n + i) % 3), price: 4.99 + i });
  }
  const total = items.reduce((sum, item) => sum + item.qty * item.price, 0);
  return { id: `o_${100000 + n}`, items, total: Math.round(total * 100) / 100 };
}

/** One throw site; the error's type is what makes two failures different issues. */
function chargeCard(order, n) {
  const kind = n % kinds;
  const error = new Error(`card processor timed out for ${order.id}`);
  error.name = kinds === 1 ? "PaymentTimeoutError" : `PaymentError${kind}`;
  throw error;
}

let served = 0;
function handleOrder(req, res) {
  const n = ++served;
  const order = priceOrder(n);
  try {
    if (failEvery > 0 && n % failEvery === 0) chargeCard(order, n);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(order));
  } catch (error) {
    // What an app's error handler does: report it, then answer 500.
    bb?.captureException(error);
    otel?.recordError(error);
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: error.message }));
  }
}

// --- Measuring. --------------------------------------------------------------------------------

const loopDelay = monitorEventLoopDelay({ resolution: 1 });
let cpuStart = process.cpuUsage();
let peakRss = process.memoryUsage().rss;
const rssTimer = setInterval(() => {
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
}, 20);
rssTimer.unref();

function control(req, res) {
  const reply = (body) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.url === "/__reset") {
    globalThis.gc?.();
    cpuStart = process.cpuUsage();
    loopDelay.reset();
    loopDelay.enable();
    peakRss = process.memoryUsage().rss;
    return reply({ ok: true });
  }
  if (req.url === "/__shutdown") {
    const started = performance.now();
    const sdkShutdown = client ? client.shutdown() : otel ? otel.shutdown() : Promise.resolve();
    void sdkShutdown.then(() => {
      // Measured after the final flush: work an SDK leaves for the end is still its work.
      const cpu = process.cpuUsage(cpuStart);
      loopDelay.disable();
      reply({
        finalFlushMs: performance.now() - started,
        otel: otel?.counts,
        cpuMs: (cpu.user + cpu.system) / 1000,
        loopP99Ms: loopDelay.percentile(99) / 1e6,
        loopMaxMs: loopDelay.max / 1e6,
        peakRssMb: Math.max(peakRss, process.memoryUsage().rss) / 2 ** 20,
        runtime: `Node ${process.versions.node}`,
      });
      server.close();
      setTimeout(() => process.exit(0), 50);
    });
    return;
  }
  res.writeHead(404).end();
}

const server = http.createServer((req, res) => {
  if (req.url?.startsWith("/__")) return control(req, res);
  // What Express sets once a route matches: the template grouped request logs are counted under.
  req.route = { path: "/orders/:id" };
  if (bb) bb.requestHandler(req, res, () => handleOrder(req, res));
  else if (otel) otel.handle(req, res, () => handleOrder(req, res));
  else handleOrder(req, res);
});
server.keepAliveTimeout = 60_000;
// BENCH_HOST=0.0.0.0 when the load comes from another container (bench/docker).
server.listen(0, process.env.BENCH_HOST ?? "127.0.0.1", () => {
  console.log(JSON.stringify({ port: server.address().port }));
});
