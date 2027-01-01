/* global window, localStorage, sessionStorage, Response, URL */
// The live demo's backend (/demo): answers the dashboard's requests inside the visitor's browser, so
// the demo needs no server, no API key and sends nothing anywhere. The page is the real dashboard.
//
// Issues and logs are the quickstart's, recorded by record.mjs. Routes and hosts are made up here to
// fit them: the same failed requests, in the same minute, and the database host they trace back to.
(function () {
  const sample = window.__BUGBUSTER_SAMPLE__;
  const BACKEND = "https://demo.bugbuster.invalid"; // .invalid never resolves, by design
  const MINUTE = 60_000;
  const DAY = 24 * 60 * MINUTE;
  const RETAINED = 7 * DAY;
  const MAX_POINTS = 120; // as the real backend's MAX_SERIES_POINTS

  // The recorded errors happened two minutes before the page was opened.
  const incident = Date.now() - 2 * MINUTE;
  const incidentMinute = Math.floor(incident / MINUTE);
  const shift = incident - Date.parse(sample.endedAt);
  const data = JSON.parse(
    JSON.stringify(sample).replace(/"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)"/g, (_, t) =>
      JSON.stringify(new Date(Date.parse(t) + shift).toISOString()),
    ),
  );

  /* ---- made-up routes and hosts ---- */

  /** A steady pseudo-random number in [0, 1) for a name and a minute: the same on every request. */
  function noise(name, minute) {
    let h = 2166136261 ^ minute;
    for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 16777619);
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
  }
  /** Busier in the daytime than at night, between 0.4 and 1. */
  const daily = (minute) => 0.7 + 0.3 * Math.sin((2 * Math.PI * (minute - 480)) / 1440);
  const round = (v, digits = 2) => Number(v.toFixed(digits));

  // `failed` matches the recorded issues: 40 checkouts and 7 invoices, all in one minute.
  const ROUTES = [
    { service: "checkout", method: "GET", route: "/cart", perMinute: 210, ok: "200", ms: [18, 46, 88] },
    { service: "checkout", method: "GET", route: "/checkout", perMinute: 64, ok: "200", ms: [142, 310, 560], failed: 40, code: "500" },
    { service: "orders", method: "GET", route: "/orders/:id", perMinute: 96, ok: "200", ms: [12, 31, 64] },
    { service: "orders", method: "GET", route: "/orders", perMinute: 64, ok: "201", ms: [88, 190, 340], failed: 40, code: "502" },
    { service: "inventory", method: "GET", route: "/reserve", perMinute: 64, ok: "200", ms: [34, 79, 150], failed: 40, code: "503" },
    { service: "billing", method: "GET", route: "/invoice", perMinute: 22, ok: "200", ms: [51, 120, 210], failed: 7, code: "500" },
  ];
  function routeMinute(r, minute) {
    const ok = Math.round(r.perMinute * daily(minute) * (0.8 + 0.4 * noise(r.route, minute)));
    return { ok, failed: minute === incidentMinute && r.failed ? r.failed : 0 };
  }
  const p95At = (r, minute) => round(r.ms[1] * (0.85 + 0.3 * noise(r.route + "p95", minute)));

  function routeSummary(r, from, to) {
    let ok = 0;
    let failed = 0;
    for (let m = from; m <= to; m++) {
      const at = routeMinute(r, m);
      ok += at.ok;
      failed += at.failed;
    }
    const requests = ok + failed;
    const [p50, p95, p99] = r.ms;
    return {
      service: r.service,
      environment: "production",
      method: r.method,
      route: r.route,
      requests,
      statusCounts: { [r.ok]: ok, ...(failed ? { [r.code]: failed } : {}) },
      serverErrors: failed,
      errorRate: requests ? failed / requests : 0,
      latencyMs: { p50, p95, p99, max: round(p99 * 1.9), avg: round(p50 * 1.2) },
    };
  }

  const GB = 1024 ** 3;
  // db-1 is where the recorded MongoServerSelectionError comes from.
  const HOSTS = [
    { host: "web-1", cores: 4, cpu: 28, memory: 8 * GB, used: 0.52, disk: 80 * GB, diskUsed: 0.41, upDays: 23 },
    { host: "web-2", cores: 4, cpu: 31, memory: 8 * GB, used: 0.55, disk: 80 * GB, diskUsed: 0.43, upDays: 23 },
    { host: "db-1", cores: 8, cpu: 37, memory: 32 * GB, used: 0.71, disk: 400 * GB, diskUsed: 0.78, upDays: 64, overloaded: true },
  ];
  const gauge = (avg, spread, digits = 2) => ({
    min: round(Math.max(0, avg - spread), digits),
    avg: round(avg, digits),
    max: round(avg + spread, digits),
  });
  function hostPoint(h, minute, minutes) {
    const hot = h.overloaded && incidentMinute >= minute - 1 && incidentMinute - 3 < minute + minutes;
    const cpu = hot ? 95 : h.cpu * daily(minute) * (0.8 + 0.4 * noise(h.host, minute));
    const used = (hot ? 0.93 : h.used) + 0.02 * noise(h.host + "memory", minute);
    const load = (cpu / 100) * h.cores * (hot ? 2.1 : 1);
    return {
      t: new Date(minute * MINUTE).toISOString(),
      samples: 4 * minutes,
      uptimeSeconds: h.upDays * 86_400 + minute * 60 - Math.floor(Date.now() / 1000),
      cpu: {
        cores: h.cores,
        usagePct: gauge(cpu, hot ? 4 : 5),
        load1: gauge(load, load * 0.15),
        load5: gauge(load * 0.9, load * 0.08),
        load15: gauge(load * 0.8, load * 0.04),
      },
      memory: {
        totalBytes: h.memory,
        availableBytes: gauge(h.memory * (1 - used), h.memory * 0.005, 0),
      },
      disks: [{ path: "/", totalBytes: h.disk, freeBytes: gauge(h.disk * (1 - h.diskUsed), 0, 0) }],
      agent: { queuedItems: gauge(2, 2), spoolBytes: gauge(0, 0), droppedItems: 0 },
    };
  }

  /* ---- answering requests ---- */

  const minuteOf = (iso, otherwise) => Math.floor((iso ? Date.parse(iso) : otherwise) / MINUTE);
  function range(q) {
    const now = Date.now();
    const oldest = Math.floor((now - RETAINED) / MINUTE);
    const to = Math.min(minuteOf(q.get("to"), now), Math.floor(now / MINUTE));
    return { from: Math.max(oldest, minuteOf(q.get("from"), 0)), to };
  }
  /** Splits a range into whole-minute steps, the way the real backend does. */
  function steps({ from, to }) {
    const minutes = Math.max(0, to - from + 1);
    const size = Math.max(1, Math.ceil(minutes / MAX_POINTS));
    return {
      size,
      starts: Array.from({ length: Math.ceil(minutes / size) }, (_, i) => from + i * size),
    };
  }
  const matches = (q, item) =>
    (!q.get("service") || q.get("service") === item.service) &&
    (!q.get("environment") || q.get("environment") === "production");

  function logs(q) {
    const levels = q.get("level") ? q.get("level").split(",") : null;
    const text = (q.get("q") || "").toLowerCase();
    const from = q.get("from") ? Date.parse(q.get("from")) : -Infinity;
    const to = q.get("to") ? Date.parse(q.get("to")) : Infinity;
    const found = data.logs.filter((l) => {
      const at = Date.parse(l.timestamp);
      return (
        (!levels || levels.includes(l.level)) &&
        (!text || l.message.toLowerCase().includes(text)) &&
        (!q.get("traceId") || (l.trace && l.trace.traceId === q.get("traceId"))) &&
        matches(q, { service: l.service.name }) &&
        at >= from &&
        at <= to
      );
    });
    const start = Number(q.get("cursor")) || 0;
    const end = start + (Number(q.get("limit")) || 100);
    return {
      logs: found.slice(start, end),
      nextCursor: end < found.length ? String(end) : undefined,
    };
  }

  /** The body for a path, or undefined for a 404. */
  function answer(path, q) {
    if (path === "/whoami") return data.whoami;
    if (path === "/issues") {
      const service = q.get("service");
      return { issues: data.issues.filter((i) => !service || i.services.includes(service)) };
    }
    if (path === "/issues/facets") return data.issueFacets;
    if (path === "/logs") return logs(q);
    if (path === "/logs/facets") return data.logFacets;
    if (path === "/routes") {
      const { from, to } = range(q);
      const routes = ROUTES.filter((r) => matches(q, r)).map((r) => routeSummary(r, from, to));
      return { truncated: false, routes: routes.sort((a, b) => b.requests - a.requests) };
    }
    if (path === "/routes/series") {
      const r = ROUTES.find(
        (x) => matches(q, x) && x.method === q.get("method") && x.route === q.get("route"),
      );
      if (!r) return { stepSeconds: 60, points: [] };
      const within = range(q);
      const { size, starts } = steps(within);
      const points = starts.map((start) => {
        const end = Math.min(start + size - 1, within.to);
        const { requests, serverErrors } = routeSummary(r, start, end);
        return { t: new Date(start * MINUTE).toISOString(), requests, serverErrors, p95Ms: p95At(r, start) };
      });
      return { stepSeconds: size * 60, points };
    }
    if (path === "/metrics/hosts") {
      const minute = Math.floor(Date.now() / MINUTE) - 1;
      const lastSeen = new Date((minute + 1) * MINUTE).toISOString();
      return {
        truncated: false,
        hosts: HOSTS.map((h) => ({ host: h.host, lastSeen, latest: hostPoint(h, minute, 1) })),
      };
    }
    if (path === "/metrics") {
      const h = HOSTS.find((x) => x.host === q.get("host"));
      if (!h) return { host: q.get("host"), stepSeconds: 60, points: [] };
      const { size, starts } = steps(range(q));
      return { host: h.host, stepSeconds: size * 60, points: starts.map((m) => hostPoint(h, m, size)) };
    }
    const [, fingerprint, part] = /^\/issues\/([^/]+)(?:\/(exemplars|causes))?$/.exec(path) || [];
    if (!fingerprint) return undefined;
    if (part) return data[part][fingerprint];
    return data.issues.find((i) => i.fingerprint === fingerprint);
  }

  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  // Every request of the page ends here. Another backend added in Settings is refused, so a real API
  // key typed into the demo is never sent anywhere.
  window.fetch = async (input) => {
    const url = new URL(String(input), BACKEND);
    if (url.origin !== BACKEND) throw new TypeError("The demo only talks to itself");
    const body = answer(decodeURIComponent(url.pathname), url.searchParams);
    return body === undefined ? json({ error: "not found" }, 404) : json(body);
  };

  // Connected to the demo and nothing else, on every visit.
  try {
    const now = new Date().toISOString();
    const { orgId, orgName, keyName } = data.whoami;
    const app = { id: `${BACKEND}#org:${orgId}`, backendUrl: BACKEND, apiKey: "demo", orgId, orgName, keyName };
    localStorage.setItem("bb_apps", JSON.stringify([{ ...app, addedAt: now, lastOpenedAt: now }]));
    sessionStorage.removeItem("bb_active_app");
  } catch {
    // Storage is blocked: the dashboard opens on its "add an application" screen.
  }
})();
