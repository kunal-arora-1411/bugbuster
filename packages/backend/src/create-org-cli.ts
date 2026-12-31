import { ControlDb } from "./db/control.js";

/**
 * Admin CLI — creates one org in the control database, with a caller-chosen dbName and API key.
 * Needs direct database access but no admin token. The HTTP equivalent is `POST /admin/orgs`
 * (enabled by BUGBUSTER_ADMIN_TOKEN), which derives the dbName and generates the key itself.
 *
 * Usage: node dist/create-org-cli.js [--if-missing] <orgId> <name> <dbName> <apiKey> [controlDbUri]
 *
 * --if-missing leaves an org that already exists as it is, instead of failing, so a setup step can
 * run on every start (docker-compose.yml).
 */
async function main() {
  const args = process.argv.slice(2);
  const ifMissing = args[0] === "--if-missing";
  if (ifMissing) args.shift();
  const [orgId, name, dbName, apiKey, controlDbUri] = args;
  if (!orgId || !name || !dbName || !apiKey) {
    console.error(
      "Usage: create-org-cli [--if-missing] <orgId> <name> <dbName> <apiKey> [controlDbUri]",
    );
    process.exit(1);
  }

  const controlDb = new ControlDb(
    controlDbUri ?? process.env.BUGBUSTER_CONTROL_DB_URI ?? "mongodb://localhost:27017",
  );
  await controlDb.connect();
  if (ifMissing && (await controlDb.getOrg(orgId))) {
    await controlDb.close();
    console.log(`Org "${orgId}" already exists; left as it is`);
    return;
  }
  await controlDb.createOrg({ orgId, name, dbName, apiKey });
  await controlDb.close();
  console.log(`Created org "${name}" (${orgId}) -> database "${dbName}"`);
}

void main();
