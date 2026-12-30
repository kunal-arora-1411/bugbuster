/* global process, console, setTimeout, Buffer */
/**
 * Runs inside the app and Agent containers. The benchmark's runner (in the load generator's
 * container) asks it, over HTTP, to start a fresh service or Agent process for every run, to stop
 * it, and for this container's own CPU time — the cgroup's count, so it includes everything the
 * container ran, to the microsecond.
 *
 *   POST /app/start   {lang, version, args}      -> {port}   the service, from bench/overhead
 *   POST /app/stop    {wait}                      -> {}       wait for it to exit, or kill it
 *   POST /agent/start {version, socket, backendUrl} -> {}     an Agent listening on `socket`
 *   POST /agent/stop                              -> {}       SIGTERM; it sends what it holds first
 *   GET  /cpu                                     -> {usageUsec}
 *
 * Every build of the code under test lives in /opt/v/<version>; the benchmark's own scripts
 * always come from /opt/v/now, so only BugBuster's version changes between runs. `lang` picks the
 * service: Node (service.mjs, any version), Python (python/service.py, in the image's virtualenv
 * with this checkout's SDK) or Go (the binary built from go/); Python and Go have only "now".
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";

const ROOT = "/opt/v";
const HARNESS = `${ROOT}/now/bench/overhead`;
const PYTHON = "/opt/py/bin/python";
const GO_SERVICE = "/opt/go/overhead-service";
let app;
let agent;
let agentRuns = 0;

/**
 * With BENCH_PROFILE_DIR set (compose.profile.yaml), every process started here writes a CPU
 * profile there when it exits, named after what it ran.
 */
const PROFILE_DIR = process.env.BENCH_PROFILE_DIR;
const profileFlags = (name) =>
  PROFILE_DIR
    ? [
        "--cpu-prof",
        `--cpu-prof-dir=${PROFILE_DIR}`,
        `--cpu-prof-name=${name}.cpuprofile`,
        "--cpu-prof-interval=200",
      ]
    : [];

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const versionDir = (version) => {
  if (!/^[a-z0-9-]+$/.test(String(version)) || !existsSync(`${ROOT}/${version}`)) {
    throw new Error(`no build of version ${version}`);
  }
  return `${ROOT}/${version}`;
};
const exited = (child, ms) =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : Promise.race([new Promise((done) => child.once("exit", done)), sleep(ms)]);

/** This container's CPU time so far, from its cgroup (v2, else v1). */
function cgroupCpuUsec() {
  try {
    const stat = readFileSync("/sys/fs/cgroup/cpu.stat", "utf8");
    return Number(/usage_usec (\d+)/.exec(stat)[1]);
  } catch {
    return Number(readFileSync("/sys/fs/cgroup/cpuacct/cpuacct.usage", "utf8")) / 1000;
  }
}

const routes = {
  "POST /app/start": async ({ lang = "node", version, args }) => {
    if (app) app.kill("SIGKILL");
    if (lang !== "node" && version !== "now") throw new Error(`${lang} has only "now"`);
    const [mode, , , failEvery] = args;
    const flags = profileFlags(`app-${version}-${mode}-failEvery${failEvery}-${Date.now()}`);
    const [command, before] =
      {
        node: [process.execPath, [...flags, "--expose-gc", `${HARNESS}/service.mjs`]],
        python: [PYTHON, [`${HARNESS}/python/service.py`]],
        go: [GO_SERVICE, []],
      }[lang] ?? [];
    if (!command) throw new Error(`no service for language ${lang}`);
    const child = spawn(command, [...before, ...args], {
      env: {
        ...process.env,
        BENCH_SDK: `${versionDir(version)}/packages/sdk-node/dist/index.js`,
        BENCH_HOST: "0.0.0.0",
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    app = child;
    const port = await new Promise((done, fail) => {
      child.stdout.once("data", (line) => done(JSON.parse(String(line)).port));
      child.once("exit", (code) => fail(new Error(`service exited ${code}`)));
    });
    return { port };
  },
  "POST /app/stop": async ({ wait }) => {
    if (!app) return {};
    const child = app;
    app = undefined;
    if (wait) await exited(child, 10_000);
    child.kill("SIGKILL");
    return {};
  },
  "POST /agent/start": async ({ version, socket, backendUrl }) => {
    if (agent) agent.kill("SIGKILL");
    const flags = profileFlags(`agent-${version}-${++agentRuns}-${Date.now()}`);
    const child = spawn(
      process.execPath,
      [...flags, `${versionDir(version)}/packages/agent/dist/index.js`],
      {
        env: {
          ...process.env,
          BUGBUSTER_AGENT_SOCKET: socket,
          BUGBUSTER_BACKEND_URL: backendUrl,
          BUGBUSTER_API_KEY: "sk_bench",
        },
        stdio: ["ignore", "ignore", "inherit"],
      },
    );
    agent = child;
    for (let i = 0; i < 200 && !existsSync(socket); i++) await sleep(25);
    if (!existsSync(socket)) throw new Error("Agent did not start");
    return {};
  },
  "POST /agent/stop": async () => {
    if (!agent) return {};
    const child = agent;
    agent = undefined;
    child.kill("SIGTERM"); // a current Agent sends what it still holds before it exits
    await exited(child, 12_000);
    child.kill("SIGKILL");
    return {};
  },
  "GET /cpu": async () => ({ usageUsec: cgroupCpuUsec() }),
};

http
  .createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const route = routes[`${req.method} ${req.url}`];
      if (!route) return res.writeHead(404).end();
      try {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
        const reply = await route(body);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
      } catch (error) {
        res.writeHead(500).end(String(error?.message ?? error));
      }
    });
  })
  .listen(7000, "0.0.0.0", () => console.log("supervisor listening on 7000"));
