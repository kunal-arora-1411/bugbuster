/* global process, console, fetch, URL */
// The quickstart's `demo` container (docker-compose.yml at the repo root): sends sample errors to a
// backend that has none yet, then serves the dashboard with that backend already added.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const apiKey = process.env.BUGBUSTER_API_KEY ?? "demo-api-key";
const ingestUrl = process.env.BUGBUSTER_INGEST_URL ?? "http://localhost:8080/ingest";
// Where the visitor's browser reaches the backend; not the address inside the compose network.
const browserUrl = process.env.BUGBUSTER_BROWSER_URL ?? "http://localhost:8080";

const res = await fetch(new URL("/issues?limit=1", ingestUrl), {
  headers: { Authorization: `Bearer ${apiKey}` },
});
if (!res.ok) throw new Error(`The backend answered HTTP ${res.status}: ${await res.text()}`);
const { issues } = await res.json();

if (issues.length === 0) {
  for (const script of ["../root-cause-demo/traffic.mjs", "./storm.mjs"]) {
    const { status } = spawnSync(process.execPath, [here(script)], { stdio: "inherit" });
    if (status !== 0) process.exit(status ?? 1);
  }
}

// The dashboard turns a saved URL and key into its first application. Only when this browser has
// none, so it never replaces applications added by hand.
const connect = `<script>
  try {
    if (!localStorage.getItem("bb_apps")) {
      localStorage.setItem("bb_backend_url", ${JSON.stringify(browserUrl)});
      localStorage.setItem("bb_api_key", ${JSON.stringify(apiKey)});
    }
  } catch (_) {}
</script>`;
const page = readFileSync(here("../../packages/dashboard/src/index.html"), "utf8").replace(
  "<head>",
  () => `<head>\n${connect}`,
);

const server = createServer((_req, reply) => {
  reply.setHeader("content-type", "text/html; charset=utf-8");
  reply.end(page);
}).listen(5173, () => {
  console.log("\n  BugBuster is ready: open http://localhost:5173\n");
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    server.closeAllConnections();
  });
}
