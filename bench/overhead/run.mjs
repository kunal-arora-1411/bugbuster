/* global process, console, performance, Buffer, setTimeout, URL, fetch */
/**
 * The same service and the same load, without telemetry, with BugBuster, with OpenTelemetry and
 * (Python) with Sentry, so the difference is what each costs the app. See README.md.
 *
 *   node run.mjs [--lang node|python|go]
 *                [--requests 20000] [--concurrency 32] [--runs 5] [--scenarios clean,some,storm]
 *                [--modes none,bugbuster,bugbuster-agent,bugbuster-logs,bugbuster-agent-logs,
 *                         bugbuster-logs-keepall,bugbuster-grouped,bugbuster-agent-grouped,otel,
 *                         sentry,sentry-tracing (Python)]
 *                [--configs none,otel,bugbuster@start,bugbuster@now,...] [--docker] [--out file.md]
 *
 * --lang picks the service under test: service.mjs (Node, the default), python/service.py or the Go
 * service in go/. Each runs the same orders API with the same scenarios, and each language has its
 * own no-telemetry baseline; the Agent and the stand-in backend are the same for all three.
 *
 * --configs names each setup as mode@version, to compare builds of the code in one run (versions
 * exist only in --docker mode, where each lives in /opt/v/<version>; see bench/docker; only Node
 * has more than one). --docker runs the service, the Agent and the stand-in backend in their own
 * containers, through the supervisors in bench/docker, instead of as child processes.
 *
 * Needs `pnpm build` first (it loads the SDK, the Agent and bench/storm's collector from dist/).
 * Outside Docker, --lang python needs Python 3.10+ with python/requirements.txt and sdks/python
 * installed (BENCH_PYTHON names the interpreter), and --lang go needs the service built
 * (`go build -o overhead-service .` in go/; BENCH_GO_SERVICE names another binary).
 */
import { fork, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { cpus, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const AGENT = join(here, "../../packages/agent/dist/index.js");

const SCENARIOS = {
  clean: { failEvery: 0, kinds: 1, label: "no request fails" },
  some: { failEvery: 10, kinds: 10, label: "1 in 10 requests fails (10 kinds of error)" },
  storm: { failEvery: 1, kinds: 1, label: "every request fails, same error (an outage)" },
};
const MODE_LABELS = {
  none: "No telemetry",
  bugbuster: "BugBuster, direct",
  "bugbuster-agent": "BugBuster, via Agent",
  "bugbuster-logs": "BugBuster + request logs, direct",
  "bugbuster-agent-logs": "BugBuster + request logs, via Agent",
  "bugbuster-logs-keepall": "BugBuster + request logs, buffer sized to keep all",
  "bugbuster-grouped": "BugBuster + request logs grouped, direct",
  "bugbuster-agent-grouped": "BugBuster + request logs grouped, via Agent",
  otel: "OpenTelemetry (OTLP/protobuf)",
  sentry: "Sentry (errors only)",
  "sentry-tracing": "Sentry + tracing (a transaction per request)",
};
/**
 * The languages, and the modes each service has. Python's "-logs" sends the access-log line the
 * app writes for every request (`capture_logs=True`); the Go SDK does not send logs yet.
 */
const LANGS = {
  node: {
    name: "Node",
    modes: Object.keys(MODE_LABELS).filter((m) => !m.startsWith("sentry")),
    labels: {},
    delay: "Event-loop delay",
    logs: "Request logs delivered",
  },
  python: {
    name: "Python",
    modes: [
      "none",
      "bugbuster",
      "bugbuster-agent",
      "bugbuster-logs",
      "bugbuster-agent-logs",
      "otel",
      "sentry",
      "sentry-tracing",
    ],
    labels: {
      "bugbuster-logs": "BugBuster + log lines, direct",
      "bugbuster-agent-logs": "BugBuster + log lines, via Agent",
    },
    delay: "Scheduling delay",
    logs: "Log lines delivered",
  },
  go: {
    name: "Go",
    modes: ["none", "bugbuster", "bugbuster-agent", "otel"],
    labels: {},
    delay: "Scheduling delay",
    logs: "Log lines delivered",
  },
};
/** Modes whose result does not depend on the BugBuster version under test. */
const VERSIONLESS = new Set(["none", "otel", "sentry", "sentry-tracing"]);

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((a) => a !== "--")
    .reduce(
      (pairs, a, i, all) =>
        a.startsWith("--")
          ? [...pairs, [a.slice(2), all[i + 1]?.startsWith("--") ? "true" : (all[i + 1] ?? "true")]]
          : pairs,
      [],
    ),
);
const REQUESTS = Number(args.requests ?? 20_000);
const CONCURRENCY = Number(args.concurrency ?? 32);
const RUNS = Number(args.runs ?? 5);
const DOCKER = args.docker === "true";
const LANG = args.lang ?? "node";
if (!LANGS[LANG]) throw new Error(`unknown language ${LANG}: node, python or go`);
const lang = LANGS[LANG];
const scenarios = (args.scenarios ?? "clean,some,storm").split(",");
/**
 * By default every mode the language has (no Agent on Windows: it listens on a Unix socket). In
 * Docker, Node's also run in both builds: the code before the latency work, and the current code.
 */
function defaultConfigs() {
  if (DOCKER && LANG === "node") {
    return "none,otel,bugbuster@start,bugbuster@now,bugbuster-agent@start,bugbuster-agent@now,bugbuster-logs@start,bugbuster-logs@now,bugbuster-agent-logs@start,bugbuster-agent-logs@now,bugbuster-grouped@now,bugbuster-agent-grouped@now";
  }
  return lang.modes
    .filter((m) => m !== "bugbuster-logs-keepall")
    .filter((m) => DOCKER || platform() !== "win32" || !m.includes("agent"))
    .join(",");
}
/** Each setup under test: a mode, and the build of BugBuster it runs ("now" outside Docker). */
const configs = (args.configs || args.modes || defaultConfigs()).split(",").map((c) => {
  const [mode, version = "now"] = c.split("@");
  if (!lang.modes.includes(mode)) throw new Error(`no mode ${mode} for ${lang.name}`);
  if (LANG !== "node" && version !== "now") {
    throw new Error(`${lang.name} has one build, "now": not ${c}`);
  }
  return { mode, version, key: VERSIONLESS.has(mode) ? mode : `${mode}@${version}` };
});
const versions = [
  ...new Set(configs.filter((c) => !VERSIONLESS.has(c.mode)).map((c) => c.version)),
];
const modeLabel = (mode) => lang.labels[mode] ?? MODE_LABELS[mode];
const label = (c) =>
  VERSIONLESS.has(c.mode) || versions.length < 2
    ? modeLabel(c.mode)
    : `${modeLabel(c.mode)} [${c.version}]`;

// --- Infrastructure: child processes here, or containers behind supervisors (bench/docker) ------

/** Local: the service, the Agent and the stand-in backend run as child processes. */
function localInfra() {
  return {
    appHost: "127.0.0.1",
    async startCollector() {
      // In its own process: counting what it receives is real work, and inside this process it
      // would stall the load whenever an SDK sends mid-run.
      const proc = fork(join(here, "collector-process.mjs"), [], { serialization: "advanced" });
      const url = await new Promise((done) => proc.once("message", (m) => done(m.url)));
      return {
        url,
        take: () =>
          new Promise((done) => {
            proc.once("message", (m) => done(m.stats));
            proc.send("take");
          }),
        stop: () =>
          new Promise((done) => {
            proc.once("exit", done);
            proc.send("stop");
          }),
      };
    },
    newSocket() {
      const dir = mkdtempSync(join(tmpdir(), "bb-overhead-"));
      return {
        socket: join(dir, "agent.sock"),
        cleanup: () => rmSync(dir, { recursive: true, force: true }),
      };
    },
    async startService(config, collectorUrl, socket, scenario) {
      const serviceArgs = [
        config.mode,
        collectorUrl,
        socket,
        String(scenario.failEvery),
        String(scenario.kinds),
      ];
      const [command, before] = {
        node: [process.execPath, ["--expose-gc", join(here, "service.mjs")]],
        python: [
          process.env.BENCH_PYTHON ?? (platform() === "win32" ? "py" : "python3"),
          [join(here, "python/service.py")],
        ],
        go: [process.env.BENCH_GO_SERVICE ?? join(here, "go/overhead-service"), []],
      }[LANG];
      const child = spawn(command, [...before, ...serviceArgs], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      const port = await new Promise((done, fail) => {
        child.stdout.once("data", (line) => done(JSON.parse(String(line)).port));
        child.once("exit", (code) => fail(new Error(`service exited ${code}`)));
      });
      return {
        port,
        exited: () =>
          new Promise((done) => (child.exitCode !== null ? done() : child.once("exit", done))),
        kill: () => child.kill(),
      };
    },
    async startAgent(_config, collectorUrl, socket) {
      const child = spawn(process.execPath, [AGENT], {
        env: {
          ...process.env,
          BUGBUSTER_AGENT_SOCKET: socket,
          BUGBUSTER_BACKEND_URL: `${collectorUrl}/ingest`,
          BUGBUSTER_API_KEY: "sk_bench",
        },
        stdio: ["ignore", "ignore", "inherit"],
      });
      for (let i = 0; i < 200 && !existsSync(socket); i++) await sleep(25);
      if (!existsSync(socket)) throw new Error("Agent did not start");
      return {
        cpuMs: async () => processCpuMs(child.pid),
        // The Agent sends what it still holds when stopped: wait for that.
        stop: async () => {
          const exited = new Promise((done) => child.once("exit", done));
          child.kill();
          await Promise.race([exited, sleep(12_000)]);
        },
      };
    },
  };
}

/**
 * Docker: the service and the Agent run in their own containers, each pinned to its own cores,
 * started fresh for every run by the supervisor there (bench/docker/supervisor.mjs); the stand-in
 * backend runs in a third (bench/docker/collector-server.mjs). The Agent's CPU is its container's
 * own cgroup count, exact to the microsecond.
 */
function dockerInfra() {
  const appSupervisor = process.env.APP_SUPERVISOR ?? "http://app:7000";
  const agentSupervisor = process.env.AGENT_SUPERVISOR ?? "http://agent:7000";
  const collectorUrl = process.env.COLLECTOR_URL ?? "http://collector:7100";
  const collectorStats = process.env.COLLECTOR_STATS ?? "http://collector:7101";
  const post = async (url, body) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  };
  let socketSeq = 0;
  return {
    appHost: new URL(appSupervisor).hostname,
    async startCollector() {
      // The containers start together; wait until all three answer before the first run.
      for (const url of [
        `${collectorStats}/take`,
        `${appSupervisor}/cpu`,
        `${agentSupervisor}/cpu`,
      ]) {
        for (let i = 0; ; i++) {
          try {
            if ((await fetch(url)).ok) break;
          } catch {
            // not listening yet
          }
          if (i === 120) throw new Error(`${url} did not come up`);
          await sleep(500);
        }
      }
      return {
        url: collectorUrl,
        take: async () => (await fetch(`${collectorStats}/take`)).json(),
        stop: async () => undefined,
      };
    },
    newSocket() {
      return {
        socket: `/run/bugbuster/agent-${process.pid}-${++socketSeq}.sock`,
        cleanup: () => undefined,
      };
    },
    async startService(config, url, socket, scenario) {
      const { port } = await post(`${appSupervisor}/app/start`, {
        lang: LANG,
        version: config.version,
        args: [config.mode, url, socket, String(scenario.failEvery), String(scenario.kinds)],
      });
      return {
        port,
        exited: () => post(`${appSupervisor}/app/stop`, { wait: true }),
        kill: () => post(`${appSupervisor}/app/stop`, { wait: false }).catch(() => undefined),
      };
    },
    async startAgent(config, url, socket) {
      await post(`${agentSupervisor}/agent/start`, {
        version: config.version,
        socket,
        backendUrl: `${url}/ingest`,
      });
      return {
        cpuMs: async () => (await (await fetch(`${agentSupervisor}/cpu`)).json()).usageUsec / 1000,
        stop: async () => post(`${agentSupervisor}/agent/stop`),
      };
    },
  };
}

const infra = DOCKER ? dockerInfra() : localInfra();

/** CPU time a process has used so far, from /proc (Linux only), in ms. */
function processCpuMs(pid) {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    return ((Number(fields[11]) + Number(fields[12])) * 1000) / 100; // utime + stime, in ticks of 1/100 s
  } catch {
    return NaN;
  }
}

// --- Load --------------------------------------------------------------------------------------

function request(agent, port, path) {
  return new Promise((done, fail) => {
    const req = http.get({ host: infra.appHost, port, path, agent }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => done({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", fail);
  });
}

async function load(port, total) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY });
  const latencies = new Float64Array(total);
  let next = 0;
  let failed = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < total) {
        const i = next++;
        const t = performance.now();
        const { status } = await request(agent, port, `/orders/${i}`);
        latencies[i] = performance.now() - t;
        if (status >= 500) failed++;
      }
    }),
  );
  const wallMs = performance.now() - started;
  agent.destroy();
  latencies.sort();
  const at = (p) => latencies[Math.min(total - 1, Math.floor(total * p))];
  return { wallMs, p50: at(0.5), p99: at(0.99), failed };
}

// --- One run -----------------------------------------------------------------------------------

async function runOnce(config, scenario, collector) {
  const { mode } = config;
  const { socket, cleanup } = infra.newSocket();
  const agent = mode.includes("agent")
    ? await infra.startAgent(config, collector.url, socket)
    : undefined;
  const logsMode = mode.includes("logs");
  const groupedMode = mode.includes("grouped");
  const service = await infra.startService(config, collector.url, socket, scenario);
  const { port } = service;
  try {
    // Warm-up: JIT, sockets, the SDK's caches. Its errors are reported too (at shutdown).
    const warmup = await load(port, 2_000);
    await sleep(200);
    await request(undefined, port, "/__reset");
    // Bytes are counted from here; records, from the start (a flush may land during warm-up).
    const early = await collector.take();
    const agentCpu0 = agent ? await agent.cpuMs() : 0;

    const result = await load(port, REQUESTS);
    // CPU, event-loop delay and memory run from /__reset to the end of the final flush.
    const { otel, ...stats } = JSON.parse((await request(undefined, port, "/__shutdown")).body);
    await service.exited();

    // The Agent forwards on its own 5-second timer; wait until it has.
    const expected = warmup.failed + result.failed;
    const expectedLogs = logsMode ? 2_000 + REQUESTS : 0;
    // Grouped: every request is counted in a route record; only a few become full lines.
    const expectedRouted = groupedMode ? 2_000 + REQUESTS : 0;
    // ...and every failed request keeps its full line, so at least that many lines arrive.
    const expectedKept = groupedMode ? expected : 0;
    let net = await collector.take();
    const sum = (key) => early[key] + net[key];
    const settled = () =>
      sum("eventsAccounted") >= expected &&
      sum("logs") + sum("bugbusterDropped") >= expectedLogs + expectedKept &&
      sum("routeRequests") >= expectedRouted;
    for (let i = 0; agent && !settled() && i < 80; i++) {
      await sleep(100);
      const more = await collector.take();
      net = {
        ...net,
        requests: net.requests + more.requests,
        wireBytes: net.wireBytes + more.wireBytes,
        folds: net.folds + more.folds,
        exemplarsStored: net.exemplarsStored + more.exemplarsStored,
        eventsAccounted: net.eventsAccounted + more.eventsAccounted,
        logs: net.logs + more.logs,
        routes: net.routes + more.routes,
        routeRequests: net.routeRequests + more.routeRequests,
        bugbusterDropped: net.bugbusterDropped + more.bugbusterDropped,
        sentryErrors: net.sentryErrors + more.sentryErrors,
        sentryTransactions: net.sentryTransactions + more.sentryTransactions,
        sentrySessions: net.sentrySessions + more.sentrySessions,
        sentryDiscardedErrors: net.sentryDiscardedErrors + more.sentryDiscardedErrors,
        sentryDiscardedTransactions:
          net.sentryDiscardedTransactions + more.sentryDiscardedTransactions,
      };
    }
    const sentry = mode.startsWith("sentry");
    const counted = sentry ? sum("sentryErrors") : sum("eventsAccounted");
    const agentCpuMs = agent ? (await agent.cpuMs()) - agentCpu0 : 0;
    return {
      ...result,
      ...stats,
      agentCpuMs,
      sentBytes: net.wireBytes,
      sends: net.requests,
      // OpenTelemetry: error spans its exporter reported sent. BugBuster: occurrences in the folds.
      // Sentry: error events received.
      counted: otel ? otel.errorsExported : counted,
      expected,
      // What a backend would store: BugBuster's fold records and kept examples, one per span, or
      // Sentry's events, transactions and session aggregates.
      records: otel
        ? otel.exported
        : sentry
          ? sum("sentryErrors") + sum("sentryTransactions") + sum("sentrySessions")
          : sum("folds") + sum("exemplarsStored") + sum("logs") + sum("routes"),
      spansDropped: otel ? otel.ended - otel.exported : 0,
      // Sentry's client reports: what its transport dropped (queue full) and said so.
      sentryLostErrors: sentry ? sum("sentryDiscardedErrors") : 0,
      sentryLostTransactions: sentry ? sum("sentryDiscardedTransactions") : 0,
      transactions: sentry ? sum("sentryTransactions") : 0,
      logs: sum("logs"),
      expectedLogs,
      routeRequests: sum("routeRequests"),
      expectedRouted,
      // Lines (or errors) the SDK's drop counters reported: the counters do not say which.
      dropped: sum("bugbusterDropped"),
    };
  } finally {
    await service.kill();
    if (agent) {
      // The Agent sends what it still holds when stopped: wait for that, and throw it away, so it
      // cannot land in the next run's counts.
      await agent.stop();
      await sleep(200);
      await collector.take();
    }
    cleanup();
  }
}

// --- Statistics --------------------------------------------------------------------------------

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/**
 * The median of `xs` and a 95% confidence interval for it, by bootstrap (2,000 resamples, a fixed
 * seed so a report is reproducible from its raw numbers).
 */
function medianWithInterval(xs) {
  let seed = 12345;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const medians = [];
  for (let i = 0; i < 2_000; i++) {
    medians.push(median(Array.from(xs, () => xs[Math.floor(rand() * xs.length)])));
  }
  medians.sort((a, b) => a - b);
  return { median: median(xs), low: medians[49], high: medians[1949] };
}

/** App CPU per request (µs) in each round. */
const cpuPerRequest = (runs) => runs.map((r) => (r.cpuMs * 1000) / REQUESTS);

/**
 * `a` minus `b`, round by round: each round runs every setup back to back, so a slow or fast
 * moment on the machine lands on both sides of the difference and cancels out.
 */
const paired = (a, b) => a.map((x, i) => x - b[i]);

// --- Report ------------------------------------------------------------------------------------

const ms = (x) => (x >= 100 ? `${Math.round(x).toLocaleString("en-US")} ms` : `${x.toFixed(1)} ms`);
const us = (x) => `${x.toFixed(1)} µs`;
const signed = (x) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(1)}`;
const interval = ({ median: m, low, high }) => `${signed(m)} µs [${signed(low)}, ${signed(high)}]`;
const pct = (x, base) => {
  if (Number.isNaN(base)) return "n/a";
  const d = ((x - base) / base) * 100;
  return `${d >= 0 ? "+" : ""}${d.toFixed(1)}%`;
};
const bytes = (b) =>
  b === 0
    ? "—"
    : b < 1024
      ? `${b} B`
      : b < 2 ** 20
        ? `${(b / 1024).toFixed(1)} KB`
        : `${(b / 2 ** 20).toFixed(1)} MB`;

const collector = await infra.startCollector();
const results = {};
const totalRuns = scenarios.length * configs.length * RUNS;
let done = 0;
for (const name of scenarios) {
  results[name] = Object.fromEntries(configs.map((c) => [c.key, []]));
  for (let run = 0; run < RUNS; run++) {
    for (const config of configs) {
      process.stderr.write(
        `\r[${++done}/${totalRuns}] ${name} · ${config.key} · run ${run + 1}      `,
      );
      results[name][config.key].push(await runOnce(config, SCENARIOS[name], collector));
    }
  }
}
process.stderr.write("\n");
await collector.stop();

const runtimeOf = Object.values(results)
  .flatMap((rows) => Object.values(rows).flat())
  .find((r) => r.runtime)?.runtime;
const lines = [
  `# Overhead (${lang.name}): the same service without telemetry, with BugBuster and with ${LANG === "python" ? "OpenTelemetry and Sentry" : "OpenTelemetry"}`,
  "",
  `${REQUESTS.toLocaleString("en-US")} requests per run (after 2,000 warm-up requests, whose errors, spans and records are counted too), ${CONCURRENCY} at a time, ${RUNS} rounds, each setup in a fresh process every round.`,
  "",
  `**Machine:** ${cpus()[0]?.model.trim()}, ${cpus().length} cores · ${platform()} · the service on ${runtimeOf ?? lang.name}` +
    (DOCKER
      ? ` · Docker, cores pinned: app ${process.env.APP_CPUS ?? "?"}, Agent ${process.env.AGENT_CPUS ?? "?"}, backend ${process.env.COLLECTOR_CPUS ?? "?"}, load ${process.env.LOADGEN_CPUS ?? "?"}`
      : ""),
];
if (LANG !== "node") {
  lines.push(
    "",
    `*${lang.delay}* is how late a thread (Python) or goroutine (Go) that sleeps 1 ms wakes up: what Node's event-loop delay measures, for a service that runs requests in threads.`,
  );
}
if (versions.length > 1) {
  lines.push(
    "",
    `**Versions:** ${versions.map((v) => `\`${v}\`${process.env[`VERSION_${v.toUpperCase()}`] ? ` (${process.env[`VERSION_${v.toUpperCase()}`]})` : ""}`).join(", ")}`,
  );
}
for (const name of scenarios) {
  const rows = results[name];
  const m = (key, field) => median(rows[key].map((r) => r[field]));
  const hasBase = Boolean(rows.none);
  const base = (field) => (hasBase ? m("none", field) : NaN);

  lines.push("", `### ${name}: ${SCENARIOS[name].label}`);
  if (hasBase) {
    lines.push(
      "",
      `App CPU added per request: the median of ${RUNS} rounds, each against that round's no-telemetry run, with a 95% confidence interval.`,
      "",
      "| | App CPU added per request [95% CI] | Agent CPU per request |",
      "|---|---:|---:|",
    );
    const none = cpuPerRequest(rows.none);
    for (const config of configs) {
      if (config.mode === "none") continue;
      const runs = rows[config.key];
      const agentCpu = config.mode.includes("agent")
        ? us((median(runs.map((r) => r.agentCpuMs)) * 1000) / REQUESTS)
        : "—";
      lines.push(
        `| ${label(config)} | ${interval(medianWithInterval(paired(cpuPerRequest(runs), none)))} | ${agentCpu} |`,
      );
    }
  }
  if (versions.length > 1) {
    const [first, last] = [versions[0], versions[versions.length - 1]];
    lines.push(
      "",
      `\`${first}\` → \`${last}\`: the change in app CPU per request, round by round, with a 95% confidence interval. An interval that does not cross zero is a real change.`,
      "",
      `| | Change per request [95% CI] |`,
      "|---|---:|",
    );
    for (const mode of [...new Set(configs.map((c) => c.mode))]) {
      const a = rows[`${mode}@${first}`];
      const b = rows[`${mode}@${last}`];
      if (!a || !b) continue;
      lines.push(
        `| ${modeLabel(mode)} | ${interval(medianWithInterval(paired(cpuPerRequest(b), cpuPerRequest(a))))} |`,
      );
    }
  }
  lines.push(
    "",
    `| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | ${lang.delay} p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | ${lang.logs} |`,
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const config of configs) {
    const { mode, key } = config;
    const isBase = mode === "none";
    const wall = m(key, "wallMs");
    const cpuPerReq = (m(key, "cpuMs") * 1000) / REQUESTS;
    const cells = [
      label(config),
      `${ms(wall)}${isBase ? "" : ` (${pct(wall, base("wallMs"))})`}`,
      Math.round((REQUESTS / wall) * 1000).toLocaleString("en-US"),
      `${ms(m(key, "p50"))} / ${ms(m(key, "p99"))}`,
      `${us(cpuPerReq)}${isBase ? "" : ` (${pct(cpuPerReq, (base("cpuMs") * 1000) / REQUESTS)})`}`,
      `${ms(m(key, "loopP99Ms"))} / ${ms(m(key, "loopMaxMs"))}`,
      isBase ? "—" : ms(m(key, "finalFlushMs")),
      `${Math.round(m(key, "peakRssMb"))} MB`,
      mode.includes("agent") ? ms(m(key, "agentCpuMs")) : "—",
      bytes(m(key, "sentBytes")),
      isBase ? "—" : m(key, "records").toLocaleString("en-US"),
      isBase
        ? "—"
        : `${m(key, "counted").toLocaleString("en-US")} of ${m(key, "expected").toLocaleString("en-US")}` +
          (m(key, "spansDropped") > 0
            ? ` (${m(key, "spansDropped").toLocaleString("en-US")} spans dropped)`
            : "") +
          (m(key, "sentryLostErrors") > 0
            ? ` (${m(key, "sentryLostErrors").toLocaleString("en-US")} dropped, reported)`
            : "") +
          (m(key, "sentryLostTransactions") > 0
            ? `; transactions: ${m(key, "transactions").toLocaleString("en-US")}, ${m(key, "sentryLostTransactions").toLocaleString("en-US")} dropped`
            : ""),
      mode.includes("grouped")
        ? `${m(key, "routeRequests").toLocaleString("en-US")} of ${m(key, "expectedRouted").toLocaleString("en-US")} counted, ${m(key, "logs").toLocaleString("en-US")} full lines`
        : !mode.includes("logs")
          ? "—"
          : `${m(key, "logs").toLocaleString("en-US")} of ${m(key, "expectedLogs").toLocaleString("en-US")}` +
            (m(key, "dropped") > 0
              ? ` (${m(key, "dropped").toLocaleString("en-US")} dropped, counted)`
              : ""),
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }
}
console.log(lines.join("\n"));
if (args.out) {
  const out = resolve(here, args.out);
  writeFileSync(out, lines.join("\n") + "\n");
  writeFileSync(out.replace(/\.md$/, ".json"), JSON.stringify(results, null, 2) + "\n");
}

function sleep(msec) {
  return new Promise((done) => setTimeout(done, msec));
}
