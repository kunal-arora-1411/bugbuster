/* global process, console */
// A real BugBuster Agent, built from this repo, as run.py runs one for the "via Agent" rows:
//   node agent.mjs SOCKET_PATH BACKEND_URL
// Prints "ready" once it listens. On SIGTERM it sends everything it holds, then exits.
import { AgentHttpClient, CircuitBreaker, UdsServer } from "/repo/packages/agent/dist/index.js";

const [socketPath, url] = process.argv.slice(2);
const agent = new UdsServer({
  socketPath,
  httpClient: new AgentHttpClient({
    url,
    apiKey: "bench",
    totalTimeoutMs: 30_000,
    maxRetries: 3,
    circuitBreaker: new CircuitBreaker({ failureThreshold: 5, cooldownMs: 30_000 }),
  }),
});
await agent.start();
console.log("ready");
process.once("SIGTERM", () => {
  // As in the Node benchmark: what the Agent still holds when the app is done, then stop.
  void agent
    .flush()
    .then(() => agent.stop())
    .finally(() => process.exit(0));
});
