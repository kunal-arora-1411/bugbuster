import { hostname } from "node:os";
import { AgentConfigSchema } from "@bugbusterhq/types";
import { CircuitBreaker } from "./circuit-breaker.js";
import { HostMetricsCollector } from "./host-metrics.js";
import { AgentHttpClient } from "./http-client.js";
import { DiskSpool } from "./spool.js";
import { UdsServer } from "./uds-server.js";

export { CircuitBreaker } from "./circuit-breaker.js";
export { AgentHttpClient, AgentHttpClientError } from "./http-client.js";
export { DiskSpool } from "./spool.js";
export { UdsServer, type MetricsQueue } from "./uds-server.js";
export { HostMetricsCollector, readHost, type HostReading } from "./host-metrics.js";
export { mergeFoldDeltas } from "./merge-fold-deltas.js";
export { mergeRouteDeltas } from "./merge-route-deltas.js";
export {
  buildMetricsEnvelope,
  buildOutgoingEnvelope,
  mergeDropCounters,
  type PrioritizedLog,
} from "./build-outgoing-envelope.js";

export async function startAgent(rawConfig: unknown): Promise<UdsServer> {
  const config = AgentConfigSchema.parse(rawConfig);

  const breaker = new CircuitBreaker({
    failureThreshold: config.circuitBreakerFailureThreshold,
    cooldownMs: config.circuitBreakerCooldownMs,
  });

  const httpClient = new AgentHttpClient({
    url: config.backendUrl,
    apiKey: config.apiKey,
    totalTimeoutMs: config.totalTimeoutMs,
    maxRetries: config.maxRetries,
    circuitBreaker: breaker,
  });
  // Metrics fail against their own breaker, so they can never open the one that guards errors.
  const metricsHttpClient = new AgentHttpClient({
    url: config.backendUrl,
    apiKey: config.apiKey,
    totalTimeoutMs: config.totalTimeoutMs,
    maxRetries: config.maxRetries,
    circuitBreaker: new CircuitBreaker({
      failureThreshold: config.circuitBreakerFailureThreshold,
      cooldownMs: config.circuitBreakerCooldownMs,
    }),
  });

  const spool = config.diskSpoolPath
    ? new DiskSpool({
        dir: config.diskSpoolPath,
        maxBytes: config.diskSpoolMaxBytes ?? 64 * 1024 * 1024,
        ttlMs: 24 * 60 * 60 * 1000,
      })
    : undefined;

  // Host metrics (metric.ts), unless turned off. The collector reads the server's queue and drop
  // counts for the Agent health it reports, so it is created first and given the server after.
  let server: UdsServer | undefined = undefined;
  const metrics = config.metrics.enabled
    ? new HostMetricsCollector({
        host: config.metrics.host ?? hostname(),
        diskPaths: config.metrics.diskPaths,
        sampleIntervalMs: config.metrics.sampleIntervalMs,
        maxBufferedWindows: config.metrics.maxBufferedWindows,
        health: {
          queuedItems: () => server?.queuedItems ?? 0,
          droppedItems: () => (server?.droppedItems ?? 0) + (spool?.droppedItems ?? 0),
          spoolBytes: () => (spool ? spool.sizeBytes() : Promise.resolve(0)),
        },
      })
    : undefined;

  server = new UdsServer({
    socketPath: config.socketPath,
    httpClient,
    metricsHttpClient,
    spool,
    metrics,
  });
  await server.start();
  metrics?.start(); // UdsServer.stop() stops it
  return server;
}

/** `BUGBUSTER_AGENT_METRICS=off` (or false, 0, no) turns host metrics off; anything else leaves them on. */
export function metricsConfigFromEnv(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const off = ["off", "false", "0", "no"].includes(
    (env.BUGBUSTER_AGENT_METRICS ?? "").trim().toLowerCase(),
  );
  const paths = (env.BUGBUSTER_AGENT_DISK_PATHS ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const host = env.BUGBUSTER_AGENT_HOST?.trim();
  return {
    enabled: !off,
    ...(host ? { host } : {}),
    ...(paths.length > 0 ? { diskPaths: paths } : {}),
  };
}

// Only run when this file is the actual process entry point (the `bugbuster-agent` bin), not
// when imported by tests or by another package composing the Agent's pieces directly.
if (process.argv[1]?.endsWith("index.js")) {
  startAgent({
    socketPath: process.env.BUGBUSTER_AGENT_SOCKET,
    backendUrl: process.env.BUGBUSTER_BACKEND_URL ?? "http://localhost:8080/ingest",
    apiKey: process.env.BUGBUSTER_API_KEY ?? "",
    diskSpoolPath: process.env.BUGBUSTER_AGENT_SPOOL_DIR,
    metrics: metricsConfigFromEnv(process.env),
  })
    .then((server) => {
      console.log(
        `bugbuster-agent listening on ${process.env.BUGBUSTER_AGENT_SOCKET ?? "(default socket path)"}`,
      );
      // Send what the Agent holds before exiting (bounded by stopTimeoutMs), on either signal.
      const shutdown = () => void server.stop().finally(() => process.exit(0));
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
    })
    .catch((err: unknown) => {
      console.error(err);
      process.exit(1);
    });
}
