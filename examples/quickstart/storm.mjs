/* global process, console */
// An error storm: the same failure 50,000 times in about 5 seconds. The SDK folds it inside this
// process, so the dashboard shows one issue with a count of 50,000.
//
//   docker compose exec demo node examples/quickstart/storm.mjs      (with the quickstart running)
import { setTimeout as sleep } from "node:timers/promises";
import { init } from "../../packages/sdk-node/dist/index.js";

const ERRORS = 50_000;
const PER_TICK = 1_000;
const TICK_MS = 100;

const client = init({
  project: "payments",
  apiKey: process.env.BUGBUSTER_API_KEY ?? "demo-api-key",
  backendUrl: process.env.BUGBUSTER_INGEST_URL ?? "http://localhost:8080/ingest",
  release: "demo",
  agentSocketPath: "/nonexistent/agent.sock", // always direct mode, even if an Agent runs here
});

class PaymentGatewayTimeout extends Error {
  name = "PaymentGatewayTimeout";
}
function chargeCard() {
  throw new PaymentGatewayTimeout("Payment gateway did not answer within 5000 ms");
}

for (let sent = 0; sent < ERRORS; sent += PER_TICK) {
  for (let i = 0; i < PER_TICK; i++) {
    try {
      chargeCard();
    } catch (err) {
      client.captureException(err);
    }
  }
  await sleep(TICK_MS);
}
await client.shutdown();
console.log(`${ERRORS.toLocaleString("en")} errors thrown. The dashboard shows them as one issue.`);
