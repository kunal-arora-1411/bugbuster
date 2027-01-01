/* global process, console, fetch, URL */
// Records sample-data.json, the issues and logs the live demo (/demo) shows, from the quickstart:
//
//   docker compose up --build -d        (at the repo root; wait for http://localhost:5173)
//   node landing-page/src/demo/record.mjs
//
// Record again after a change to the format of the backend's answers. Routes and hosts are not
// recorded: the quickstart sends none, so browser-backend.js makes them up.
import { writeFileSync } from "node:fs";

const backend = process.env.BUGBUSTER_BACKEND ?? "http://localhost:8080";
async function get(path) {
  const res = await fetch(backend + path, { headers: { Authorization: "Bearer demo-api-key" } });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

const { issues } = await get("/issues");
const exemplars = {};
const causes = {};
for (const { fingerprint } of issues) {
  exemplars[fingerprint] = await get(`/issues/${fingerprint}/exemplars`);
  causes[fingerprint] = await get(`/issues/${fingerprint}/causes`);
}
const { logs, nextCursor } = await get("/logs?limit=500");
if (nextCursor) throw new Error("More than one page of logs: start from an empty quickstart.");

// Times are moved to the present when the demo opens, by how long ago this was.
const endedAt = issues.map((i) => i.lastSeen).sort().at(-1);
const data = {
  endedAt,
  whoami: await get("/whoami"),
  issues,
  issueFacets: await get("/issues/facets"),
  exemplars,
  causes,
  logs,
  logFacets: await get("/logs/facets"),
};
writeFileSync(new URL("./sample-data.json", import.meta.url), JSON.stringify(data, null, 1) + "\n");
console.log(`Recorded ${issues.length} issues and ${logs.length} log lines.`);
