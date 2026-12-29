import { zodToJsonSchema } from "zod-to-json-schema";
import {
  BugBusterEventSchema,
  EnvelopeItemSchema,
  HostMetricsSchema,
  IssueSchema,
  LogEntrySchema,
  SampleDirectiveSchema,
  HEADER_CONFIG_VERSION,
  HEADER_RETRY_AFTER,
  HEADER_SAMPLE_DIRECTIVE,
  HEADER_SUPPRESS_FINGERPRINTS,
} from "@bugbusterhq/types";

/**
 * The OpenAPI 3.1 description of every HTTP route this backend serves — what `GET /openapi.json`
 * returns and what Swagger UI at `GET /docs` renders. docs/openapi.json is a committed copy
 * (regenerate with `pnpm --filter @bugbusterhq/backend openapi`).
 *
 * The data shapes are GENERATED from the same zod schemas the backend validates and serves with
 * (@bugbusterhq/types), so the documented Issue / Event / LogEntry can't drift from the real ones.
 * The paths are written by hand; test/unit/openapi.test.ts fails if a registered route is missing
 * from them, or if the committed copy is stale.
 */

/** zod → JSON Schema (2020-12-compatible, which is what OpenAPI 3.1 uses), inlined, no `$schema`. */
function schemaOf(schema: Parameters<typeof zodToJsonSchema>[0]): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = zodToJsonSchema(schema, {
    target: "jsonSchema7",
    $refStrategy: "none",
  }) as Record<string, unknown>;
  return rest;
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const json = (schema: unknown, description: string) => ({
  description,
  content: { "application/json": { schema } },
});

const errorResponse = (description: string, example: string) => ({
  description,
  content: { "application/json": { schema: ref("Error"), example: { error: example } } },
});

const unauthorized = errorResponse("Missing or unknown API key.", "invalid api key");
const orgDisabled = errorResponse(
  "The organization has been disabled by an operator. Nothing to retry; ask them to enable it.",
  "organization is disabled",
);

const cursorParam = {
  name: "cursor",
  in: "query",
  required: false,
  description:
    "Opaque token from a previous response's `nextCursor`. Omit for the first page. Never " +
    "construct or parse it client-side.",
  schema: { type: "string" },
};

const adminUnauthorized = errorResponse("Missing or wrong admin token.", "invalid admin token");
const adminDisabled = errorResponse(
  "Admin routes are disabled (no admin token configured).",
  "not found",
);
const orgIdParam = { name: "orgId", in: "path", required: true, schema: { type: "string" } };

const retentionDaysSchema = {
  type: "integer",
  minimum: 0,
  maximum: 3650,
  description:
    "Days to keep this organization's log lines; 0 keeps them forever. Omit for the backend's default.",
};

const collectionStorageSchema = {
  type: "object",
  required: ["documents", "dataBytes", "storageBytes", "indexBytes"],
  properties: {
    documents: { type: "integer" },
    dataBytes: { type: "integer", description: "Uncompressed size of the documents." },
    storageBytes: { type: "integer", description: "Size on disk of the documents, compressed." },
    indexBytes: { type: "integer", description: "Size on disk of the indexes." },
    compression: { type: "string", description: "zstd, snappy, zlib or none." },
  },
};

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: "null" }] });

const fingerprintParam = {
  name: "fingerprint",
  in: "path",
  required: true,
  description: "The issue's fingerprint, as returned in `GET /issues`.",
  schema: { type: "string" },
};

export function buildOpenApiDocument(): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "BugBuster API",
      version: "1",
      description:
        "Ingest and Query API of the BugBuster backend.\n\n" +
        "Every route except `/openapi.json`, `/docs` and the admin routes needs your " +
        "organization's API key as `Authorization: Bearer <apiKey>`. The key decides which " +
        "organization's database a request reads or writes — there is no way to address another " +
        "organization's data. Admin routes take the backend's `BUGBUSTER_ADMIN_TOKEN` instead.\n\n" +
        "You normally never call `POST /ingest` yourself: the SDK (`@bugbusterhq/sdk-node`) or the " +
        "Agent does. The `GET` routes are what the dashboard uses, and are safe to script against.",
    },
    // Only a local default here: every deployment is someone's own. The copy a backend serves at
    // /openapi.json additionally lists itself ("/") first.
    servers: [{ url: "http://localhost:8080", description: "Local development" }],
    security: [{ bearerAuth: [] }],
    tags: [
      { name: "Organization", description: "Which organization an API key belongs to." },
      { name: "Issues", description: "Folded errors: one issue per fingerprint." },
      { name: "Logs", description: "Application log lines, stored one by one." },
      {
        name: "Routes",
        description: "Request logs grouped per route: counts, status codes and latency.",
      },
      {
        name: "Metrics",
        description: "Host metrics from the Agent: CPU, memory, disk and uptime per minute.",
      },
      { name: "Ingest", description: "Where the SDK and Agent send data." },
      { name: "Admin", description: "Operator-only: needs the backend's admin token." },
      { name: "Internal", description: "For schedulers: needs the backend's cron secret." },
      { name: "Meta", description: "This API description." },
    ],
    paths: {
      "/whoami": {
        get: {
          tags: ["Organization"],
          operationId: "whoami",
          summary: "The organization and key an API key belongs to",
          description:
            "Lets a client check a key and show which organization it is looking at. The " +
            "dashboard calls it when a key is added, and names the saved key after the organization.",
          responses: {
            "200": json(
              {
                type: "object",
                required: ["orgId", "orgName"],
                properties: {
                  orgId: { type: "string", description: "The organization's id." },
                  orgName: {
                    type: "string",
                    description: "The organization's display name, as set on the admin page.",
                  },
                  keyName: {
                    type: "string",
                    description: "The name of the key the request was made with.",
                  },
                },
              },
              "The key's organization.",
            ),
            "401": unauthorized,
            "403": orgDisabled,
          },
        },
      },
      "/issues": {
        get: {
          tags: ["Issues"],
          operationId: "listIssues",
          summary: "List issues, most recently seen first",
          parameters: [
            {
              name: "limit",
              in: "query",
              required: false,
              description: "Issues per page. Values above 200 are capped at 200.",
              schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
            },
            {
              name: "service",
              in: "query",
              required: false,
              description: "Only issues seen in this service (the SDK's `project`).",
              schema: { type: "string" },
            },
            cursorParam,
          ],
          responses: {
            "200": json(
              {
                type: "object",
                required: ["issues"],
                properties: {
                  issues: { type: "array", items: ref("Issue") },
                  nextCursor: {
                    type: "string",
                    description: "Present only when more issues remain.",
                  },
                },
              },
              "A page of issues.",
            ),
            "400": errorResponse("The cursor is not valid.", "invalid cursor"),
            "401": unauthorized,
            "403": orgDisabled,
          },
        },
      },
      "/issues/facets": {
        get: {
          tags: ["Issues"],
          operationId: "getIssueFacets",
          summary: "Distinct services issues were seen in",
          description: "For the Issues view's service filter.",
          responses: {
            "200": json(
              {
                type: "object",
                required: ["services"],
                properties: { services: { type: "array", items: { type: "string" } } },
              },
              "Sorted distinct service names.",
            ),
            "401": unauthorized,
            "403": orgDisabled,
          },
        },
      },
      "/issues/{fingerprint}": {
        get: {
          tags: ["Issues"],
          operationId: "getIssue",
          summary: "Get one issue",
          parameters: [fingerprintParam],
          responses: {
            "200": json(ref("Issue"), "The issue."),
            "401": unauthorized,
            "403": orgDisabled,
            "404": errorResponse(
              "No such fingerprint in your organization (also returned when it exists only in " +
                "another organization).",
              "not found",
            ),
          },
        },
      },
      "/issues/{fingerprint}/causes": {
        get: {
          tags: ["Issues"],
          operationId: "getIssueCauses",
          summary: "Get an issue's causes, effects and root cause",
          description:
            "Cause and effect across services. When a service answers another traced service " +
            "with a 5xx, it names the issue it failed with (the `X-BB-Cause` response header), " +
            "and the caller's later errors in that request are counted against it. `causedBy` " +
            "lists the issues that failed first, downstream, when this one happened; `caused` " +
            "the issues this one led to upstream; both strongest first, at most 20. `share` is " +
            "how much of the effect a link explains (link count / effect count). `rootCause` " +
            "follows the strongest cause while its share is at least 0.5, and is null when this " +
            "issue is not a symptom of another.",
          parameters: [fingerprintParam],
          responses: {
            "200": json(
              {
                type: "object",
                required: ["rootCause", "causedBy", "caused"],
                properties: {
                  rootCause: {
                    oneOf: [
                      {
                        type: "object",
                        required: ["issue", "path"],
                        properties: {
                          issue: ref("Issue"),
                          path: {
                            type: "array",
                            items: { type: "string" },
                            description: "Fingerprints walked, this issue first, the root last.",
                          },
                        },
                      },
                      { type: "null" },
                    ],
                  },
                  causedBy: { type: "array", items: ref("CauseEntry") },
                  caused: { type: "array", items: ref("CauseEntry") },
                },
              },
              "The issue's neighbourhood in the cause graph.",
            ),
            "401": unauthorized,
            "403": orgDisabled,
            "404": errorResponse("No such fingerprint in your organization.", "not found"),
          },
        },
      },
      "/issues/{fingerprint}/exemplars": {
        get: {
          tags: ["Issues"],
          operationId: "getIssueExemplars",
          summary: "Get an issue's full example events",
          description:
            "The handful of complete events kept for an issue (first, last, slowest, one per " +
            "release, one novel stack), in the order of the issue's `exemplarRefs`.",
          parameters: [fingerprintParam],
          responses: {
            "200": json(
              {
                type: "object",
                required: ["exemplars"],
                properties: { exemplars: { type: "array", items: ref("Event") } },
              },
              "The example events.",
            ),
            "401": unauthorized,
            "403": orgDisabled,
            "404": errorResponse("No such fingerprint in your organization.", "not found"),
          },
        },
      },
      "/logs": {
        get: {
          tags: ["Logs"],
          operationId: "queryLogs",
          summary: "Search log lines, newest first",
          description:
            "All filters are optional and combine with AND. Paginate by passing `nextCursor` back " +
            "as `cursor` with the same filters.",
          parameters: [
            {
              name: "level",
              in: "query",
              required: false,
              description: "Comma-separated levels to include, e.g. `warn,error`.",
              schema: { type: "string", example: "warn,error" },
            },
            {
              name: "q",
              in: "query",
              required: false,
              description: "Case-insensitive substring of the message (first 200 characters used).",
              schema: { type: "string" },
            },
            {
              name: "service",
              in: "query",
              required: false,
              description: "Exact service name (`service.name`).",
              schema: { type: "string" },
            },
            {
              name: "environment",
              in: "query",
              required: false,
              description: "Exact environment (`service.environment`).",
              schema: { type: "string" },
            },
            {
              name: "traceId",
              in: "query",
              required: false,
              description: "Only lines from this trace — everything one request logged.",
              schema: { type: "string" },
            },
            {
              name: "from",
              in: "query",
              required: false,
              description: "Earliest timestamp, inclusive (ISO 8601).",
              schema: { type: "string", format: "date-time" },
            },
            {
              name: "to",
              in: "query",
              required: false,
              description: "Latest timestamp, inclusive (ISO 8601). Must not be before `from`.",
              schema: { type: "string", format: "date-time" },
            },
            {
              name: "limit",
              in: "query",
              required: false,
              description: "Lines per page. Values above 500 are capped at 500.",
              schema: { type: "integer", minimum: 1, maximum: 500, default: 100 },
            },
            cursorParam,
          ],
          responses: {
            "200": json(
              {
                type: "object",
                required: ["logs"],
                properties: {
                  logs: { type: "array", items: ref("LogEntry") },
                  nextCursor: {
                    type: "string",
                    description: "Present only when more lines remain.",
                  },
                },
              },
              "A page of log lines.",
            ),
            "400": errorResponse(
              "A filter is malformed (unknown level, unparseable date, `from` after `to`, bad cursor).",
              "invalid level: fatal",
            ),
            "401": unauthorized,
            "403": orgDisabled,
          },
        },
      },
      "/logs/facets": {
        get: {
          tags: ["Logs"],
          operationId: "getLogFacets",
          summary: "Distinct services and environments",
          description:
            "For filter dropdowns. Cached per organization for up to 60 seconds, so a brand-new " +
            "service can take a minute to appear.",
          responses: {
            "200": json(
              {
                type: "object",
                required: ["services", "environments"],
                properties: {
                  services: { type: "array", items: { type: "string" } },
                  environments: { type: "array", items: { type: "string" } },
                },
              },
              "Sorted distinct values.",
            ),
            "401": unauthorized,
            "403": orgDisabled,
          },
        },
      },
      "/routes": {
        get: {
          tags: ["Routes"],
          operationId: "queryRoutes",
          summary: "Requests per route, most requested first",
          description:
            "Grouped request logs (the SDK's `logRequests: { group: true }`), added up over the " +
            "time range per service, environment, method and route. Stored per minute, so `from` " +
            "is rounded down to its minute. Latency percentiles are computed from the added " +
            "histograms and are within about 9% of the true value; `max` and `avg` are exact. " +
            "The full log lines of failed, slow and example requests are in `GET /logs`, with " +
            "`fields.kept` saying why each was kept.",
          parameters: [
            {
              name: "service",
              in: "query",
              required: false,
              description: "Exact service name.",
              schema: { type: "string" },
            },
            {
              name: "environment",
              in: "query",
              required: false,
              description: "Exact environment.",
              schema: { type: "string" },
            },
            {
              name: "from",
              in: "query",
              required: false,
              description: "Start of the range, inclusive, rounded down to the minute (ISO 8601).",
              schema: { type: "string", format: "date-time" },
            },
            {
              name: "to",
              in: "query",
              required: false,
              description: "End of the range, inclusive (ISO 8601). Must not be before `from`.",
              schema: { type: "string", format: "date-time" },
            },
            {
              name: "limit",
              in: "query",
              required: false,
              description: "Most routes returned. Values above 1000 are capped at 1000.",
              schema: { type: "integer", minimum: 1, maximum: 1000, default: 100 },
            },
          ],
          responses: {
            "200": json(
              {
                type: "object",
                required: ["routes", "truncated"],
                properties: {
                  routes: { type: "array", items: ref("RouteSummary") },
                  truncated: {
                    type: "boolean",
                    description: "True when more routes matched than `limit`.",
                  },
                },
              },
              "Routes, most requested first.",
            ),
            "400": errorResponse(
              "A filter is malformed (unparseable date, `from` after `to`).",
              "invalid from",
            ),
            "401": unauthorized,
            "403": orgDisabled,
          },
        },
      },
      "/routes/series": {
        get: {
          tags: ["Routes"],
          operationId: "getRouteSeries",
          summary: "One route over time",
          description:
            "Requests, 5xx and p95 latency per step for one route, for a sparkline. The step is a " +
            "whole number of minutes, chosen so the range fits in 120 points; every step is " +
            "present, with zero requests where there were none. Without `from`, the series starts " +
            "at the route's first stored minute.",
          parameters: [
            ...["service", "environment", "method", "route"].map((name) => ({
              name,
              in: "query",
              required: true,
              description: `The route's \`${name}\`, exactly as \`GET /routes\` returned it.`,
              schema: { type: "string" },
            })),
            {
              name: "from",
              in: "query",
              required: false,
              description: "Start of the range, inclusive, rounded down to the minute (ISO 8601).",
              schema: { type: "string", format: "date-time" },
            },
            {
              name: "to",
              in: "query",
              required: false,
              description: "End of the range, inclusive (ISO 8601).",
              schema: { type: "string", format: "date-time" },
            },
          ],
          responses: {
            "200": json(
              {
                type: "object",
                required: ["stepSeconds", "points"],
                properties: {
                  stepSeconds: { type: "integer", description: "Width of each point." },
                  points: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["t", "requests", "serverErrors", "p95Ms"],
                      properties: {
                        t: { type: "string", format: "date-time", description: "Step start." },
                        requests: { type: "integer" },
                        serverErrors: { type: "integer" },
                        p95Ms: { type: ["number", "null"] },
                      },
                    },
                  },
                },
              },
              "Oldest first. Empty when the route has no requests in the range.",
            ),
            "400": errorResponse(
              "A required parameter is missing or a date is malformed.",
              "route is required",
            ),
            "401": unauthorized,
            "403": orgDisabled,
          },
        },
      },
      "/metrics/hosts": {
        get: {
          tags: ["Metrics"],
          operationId: "listMetricHosts",
          summary: "Every host that reported metrics, most recently heard from first",
          description:
            "Hosts that sent metrics within the retention (7 days), each with its latest minute. " +
            "Hosts are named by the Agent: `os.hostname()`, or `BUGBUSTER_AGENT_HOST`.",
          responses: {
            "200": json(
              {
                type: "object",
                required: ["hosts", "truncated"],
                properties: {
                  hosts: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["host", "lastSeen", "latest"],
                      properties: {
                        host: { type: "string" },
                        lastSeen: {
                          type: "string",
                          format: "date-time",
                          description: "End of the host's latest reported minute.",
                        },
                        latest: ref("HostMetricsPoint"),
                      },
                    },
                  },
                  truncated: {
                    type: "boolean",
                    description:
                      "True when more than 500 hosts reported; the oldest were left out.",
                  },
                },
              },
              "Hosts, most recently heard from first.",
            ),
            "401": unauthorized,
            "403": orgDisabled,
          },
        },
      },
      "/metrics": {
        get: {
          tags: ["Metrics"],
          operationId: "getHostMetrics",
          summary: "One host's metrics over time",
          description:
            "CPU, load, memory, swap, each disk and the Agent's own health per step. The step is " +
            "a whole number of minutes, chosen so the range fits in 120 points; minutes in one " +
            "step are combined (lowest `min`, highest `max`, `avg` weighted by samples). Every " +
            "step is present: one the host did not report in has `samples: 0` and nulls. Without " +
            "`from`, the series starts at the host's first stored minute.",
          parameters: [
            {
              name: "host",
              in: "query",
              required: true,
              description: "The host, exactly as `GET /metrics/hosts` returned it.",
              schema: { type: "string" },
            },
            {
              name: "from",
              in: "query",
              required: false,
              description: "Start of the range, inclusive, rounded down to the minute (ISO 8601).",
              schema: { type: "string", format: "date-time" },
            },
            {
              name: "to",
              in: "query",
              required: false,
              description: "End of the range, inclusive (ISO 8601). Must not be before `from`.",
              schema: { type: "string", format: "date-time" },
            },
          ],
          responses: {
            "200": json(
              {
                type: "object",
                required: ["host", "stepSeconds", "points"],
                properties: {
                  host: { type: "string" },
                  stepSeconds: { type: "integer", description: "Width of each point." },
                  points: { type: "array", items: ref("HostMetricsPoint") },
                },
              },
              "Oldest first. Empty when the host has no metrics in the range.",
            ),
            "400": errorResponse("`host` is missing or a date is malformed.", "host is required"),
            "401": unauthorized,
            "403": orgDisabled,
          },
        },
      },
      "/ingest": {
        post: {
          tags: ["Ingest"],
          operationId: "ingest",
          summary: "Send a batch of telemetry (used by the SDK and Agent)",
          description:
            "The body is NDJSON: one `EnvelopeItem` JSON object per line. Items of type `fold` and " +
            "`exemplar` become issues, `log` items are stored as log lines (invalid ones are " +
            "dropped individually), `route` items are added to their route's per-minute request " +
            "counts (see `GET /routes`), `metric` items (from the Agent) are stored per host and " +
            "minute (see `GET /metrics`), and `meta` items carry drop counters. A backend that " +
            "predates an item type ignores it and accepts the rest. Re-sending a batch " +
            "is safe for logs (deduplicated by `logId`); folds and routes are counts, so a batch " +
            "that was accepted (202) must not be sent again.\n\n" +
            "The response headers are backpressure directives the sender should obey.",
          parameters: [
            {
              name: "Content-Encoding",
              in: "header",
              required: false,
              description: "`zstd` when the body is zstd-compressed (the Agent always compresses).",
              schema: { type: "string", enum: ["zstd"] },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/x-ndjson": {
                schema: { type: "string", description: "One `EnvelopeItem` per line." },
                example:
                  '{"type":"log","priority":1,"payload":{"logId":"01J9Z0000000000000000000AB",' +
                  '"timestamp":"2026-10-30T09:00:00.000Z","level":"info","message":"order placed",' +
                  '"fields":{"orderId":"o_1042"},"service":{"name":"orders-api","version":"1.4.2",' +
                  '"environment":"production"}}}\n',
              },
            },
          },
          responses: {
            "202": {
              description: "Accepted.",
              headers: {
                [HEADER_SAMPLE_DIRECTIVE]: {
                  description: "Sample rates (0–1) the sender should apply per data type.",
                  schema: { type: "string", contentMediaType: "application/json" },
                  example: '{"error":1,"log":1,"span":1}',
                },
                [HEADER_SUPPRESS_FINGERPRINTS]: {
                  description: "JSON array of fingerprints to send counts for but no examples.",
                  schema: { type: "string", contentMediaType: "application/json" },
                  example: "[]",
                },
                [HEADER_CONFIG_VERSION]: {
                  description: "Changes whenever the directives change.",
                  schema: { type: "string" },
                },
                [HEADER_RETRY_AFTER]: {
                  description: "Seconds to wait before sending again. Only present when set.",
                  schema: { type: "string" },
                },
              },
            },
            "401": unauthorized,
            "403": orgDisabled,
            "413": {
              description: "The body is larger than the backend's limit (2 MB by default).",
            },
          },
        },
      },
      "/admin/orgs": {
        get: {
          tags: ["Admin"],
          operationId: "listOrgs",
          summary: "List organizations with their status and keys",
          description:
            "Every organization with its status, the log retention in effect, and its keys (names, " +
            "dates and last use; never the keys themselves or their hashes).",
          security: [{ adminToken: [] }],
          responses: {
            "200": json(
              {
                type: "object",
                required: ["orgs", "emailAlerts"],
                properties: {
                  orgs: { type: "array", items: ref("AdminOrg") },
                  emailAlerts: {
                    type: "object",
                    required: ["configured"],
                    description: "Whether this backend can send alert emails, and from where.",
                    properties: {
                      configured: { type: "boolean" },
                      from: { type: "string", format: "email" },
                    },
                  },
                },
              },
              "The organizations, sorted by id.",
            ),
            "401": adminUnauthorized,
            "404": adminDisabled,
          },
        },
        post: {
          tags: ["Admin"],
          operationId: "createOrg",
          summary: "Create an organization and its first API key",
          description:
            "Creates the organization (its data goes to its own database, " +
            "`bugbuster_org_<orgId>`) and its first named key, and returns that key. **The key is " +
            "shown only in this response**: only a hash is stored, so it can't be retrieved later.\n\n" +
            "Needs the backend's `BUGBUSTER_ADMIN_TOKEN` as the bearer token. When the backend " +
            "has no admin token configured, the admin routes answer `404`.",
          security: [{ adminToken: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["orgId", "name"],
                  properties: {
                    orgId: {
                      type: "string",
                      pattern: "^[a-z0-9][a-z0-9_-]{0,39}$",
                      description: "Permanent id; also names the org's database.",
                    },
                    name: { type: "string", minLength: 1, maxLength: 200 },
                    logRetentionDays: retentionDaysSchema,
                    keyName: {
                      type: "string",
                      minLength: 1,
                      maxLength: 100,
                      description: 'Name of the first key. Default "Default key".',
                    },
                  },
                },
                example: { orgId: "acme", name: "Acme Corp", keyName: "checkout-api production" },
              },
            },
          },
          responses: {
            "201": json(
              {
                type: "object",
                required: ["orgId", "name", "dbName", "apiKey", "keyId"],
                properties: {
                  orgId: { type: "string" },
                  name: { type: "string" },
                  dbName: { type: "string" },
                  keyId: { type: "string" },
                  apiKey: {
                    type: "string",
                    description: "Give this to the organization. It is not shown again.",
                  },
                  logRetentionDays: {
                    type: "integer",
                    description: "Present only when the org was created with its own retention.",
                  },
                },
              },
              "Created.",
            ),
            "400": errorResponse(
              "`orgId`, `name`, `logRetentionDays` or `keyName` is invalid.",
              "name must be 1-200 characters",
            ),
            "401": adminUnauthorized,
            "404": adminDisabled,
            "409": errorResponse(
              "The orgId, or its database name, is already taken.",
              "an org with this id or database already exists",
            ),
          },
        },
      },
      "/admin/orgs/{orgId}": {
        patch: {
          tags: ["Admin"],
          operationId: "updateOrg",
          summary: "Rename, change retention, or disable an organization",
          description:
            "Send any of these:\n\n" +
            "- `name`: the display name.\n" +
            "- `logRetentionDays`: days to keep log lines (`0` keeps them forever), or `null` to use " +
            "the backend's `BUGBUSTER_LOG_RETENTION_DAYS`. Applied to the organization's retention " +
            "index immediately, for every backend process.\n" +
            "- `disabled`: `true` refuses every request with the organization's keys (`403 " +
            "organization is disabled`) until it is set back to `false`. Data is kept. Takes effect " +
            "within a minute on every backend instance.",
          security: [{ adminToken: [] }],
          parameters: [orgIdParam],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  minProperties: 1,
                  properties: {
                    name: { type: "string", minLength: 1, maxLength: 200 },
                    logRetentionDays: { ...retentionDaysSchema, type: ["integer", "null"] },
                    disabled: { type: "boolean" },
                  },
                },
                example: { logRetentionDays: 30 },
              },
            },
          },
          responses: {
            "200": json(ref("AdminOrg"), "The organization now."),
            "400": errorResponse(
              "Nothing to change, or a value is invalid.",
              "logRetentionDays must be a whole number from 0 (keep forever) to 3650",
            ),
            "401": adminUnauthorized,
            "404": errorResponse(
              "No such organization, or admin routes are disabled.",
              "no such org",
            ),
          },
        },
      },
      "/admin/orgs/{orgId}/alerts": {
        put: {
          tags: ["Admin"],
          operationId: "setOrgAlerts",
          summary: "Set an organization's email alerts",
          description:
            "Replaces the organization's alert settings. When alerts are on, each recipient gets an " +
            "email when one of the organization's services reports an error BugBuster hasn't seen " +
            "before; new errors that arrive together share one email, and at most " +
            "`BUGBUSTER_ALERTS_MAX_PER_HOUR` emails go out per hour (the rest wait and go together).\n\n" +
            "- `services` / `environments`: only issues seen in one of these. Empty = all.\n" +
            "- `spikes` (default `true`): also email when a known error spikes: at least 20 events " +
            "in one clock hour and at least 5 times its average per hour over the 24 hours before. " +
            "Needs a day of counts for the issue first; an issue alerts for a spike at most once " +
            "every 6 hours.\n" +
            "- Switching alerts on starts from now: issues that appeared while they were off are " +
            "not emailed.\n\n" +
            "Settings can be saved before the backend is set up to send email " +
            "(`emailAlerts.configured` in `GET /admin/orgs`); they apply once it is.",
          security: [{ adminToken: [] }],
          parameters: [orgIdParam],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["enabled"],
                  properties: {
                    enabled: { type: "boolean" },
                    recipients: {
                      type: "array",
                      maxItems: 20,
                      items: { type: "string", format: "email" },
                      description: "Required (at least one) when `enabled` is true.",
                    },
                    services: { type: "array", maxItems: 50, items: { type: "string" } },
                    environments: { type: "array", maxItems: 50, items: { type: "string" } },
                    includeStack: {
                      type: "boolean",
                      default: true,
                      description: "Whether emails include the top of the stack trace.",
                    },
                    spikes: {
                      type: "boolean",
                      default: true,
                      description:
                        "Whether a known error happening far more often than usual alerts.",
                    },
                  },
                },
                example: {
                  enabled: true,
                  recipients: ["dev@example.com"],
                  environments: ["production"],
                },
              },
            },
          },
          responses: {
            "200": json(ref("AdminOrg"), "The organization now."),
            "400": errorResponse(
              "A value is invalid.",
              "add at least one recipient to switch alerts on",
            ),
            "401": adminUnauthorized,
            "404": errorResponse(
              "No such organization, or admin routes are disabled.",
              "no such org",
            ),
          },
        },
      },
      "/admin/orgs/{orgId}/alerts/test": {
        post: {
          tags: ["Admin"],
          operationId: "testOrgAlerts",
          summary: "Send a test alert email",
          description: "Sends a test email to the organization's saved recipients.",
          security: [{ adminToken: [] }],
          parameters: [orgIdParam],
          responses: {
            "200": json(
              {
                type: "object",
                required: ["sentTo"],
                properties: { sentTo: { type: "integer", description: "Recipients emailed." } },
              },
              "Sent.",
            ),
            "400": errorResponse("No recipients saved yet.", "save at least one recipient first"),
            "401": adminUnauthorized,
            "404": errorResponse(
              "No such organization, or admin routes are disabled.",
              "no such org",
            ),
            "409": errorResponse(
              "This backend has no email provider configured.",
              "email alerts are not set up on this backend: set BUGBUSTER_BREVO_API_KEY and BUGBUSTER_ALERTS_FROM",
            ),
            "502": errorResponse(
              "Brevo refused the email; the message says why.",
              "Brevo refused the email (HTTP 401: Key not found)",
            ),
          },
        },
      },
      "/admin/orgs/{orgId}/keys": {
        post: {
          tags: ["Admin"],
          operationId: "createKey",
          summary: "Create another API key for an organization",
          description:
            "Give each service or person its own key, so one can be revoked without affecting the " +
            "others. **The key is shown only in this response.**",
          security: [{ adminToken: [] }],
          parameters: [orgIdParam],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name"],
                  properties: { name: { type: "string", minLength: 1, maxLength: 100 } },
                },
                example: { name: "orders-worker production" },
              },
            },
          },
          responses: {
            "201": json(
              {
                allOf: [
                  ref("ApiKeyInfo"),
                  {
                    type: "object",
                    required: ["apiKey"],
                    properties: { apiKey: { type: "string", description: "Not shown again." } },
                  },
                ],
              },
              "Created.",
            ),
            "400": errorResponse("`name` is missing or invalid.", "name must be 1-100 characters"),
            "401": adminUnauthorized,
            "404": errorResponse(
              "No such organization, or admin routes are disabled.",
              "no such org",
            ),
          },
        },
      },
      "/admin/orgs/{orgId}/keys/{keyId}": {
        delete: {
          tags: ["Admin"],
          operationId: "revokeKey",
          summary: "Revoke one API key",
          description:
            "Requests with this key get `401 invalid api key` from now on, within a minute on every " +
            "backend instance. The organization's other keys keep working. The key stays listed, " +
            "marked revoked. Revoking twice is harmless.",
          security: [{ adminToken: [] }],
          parameters: [
            orgIdParam,
            { name: "keyId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": json(ref("ApiKeyInfo"), "The key, now revoked."),
            "401": adminUnauthorized,
            "404": errorResponse("No such key in this organization.", "no such key"),
          },
        },
      },
      "/admin/maintenance/cleanup-events": {
        post: {
          tags: ["Admin"],
          operationId: "cleanupEvents",
          summary: "Delete example events no issue uses",
          description:
            "Backends before the exemplar fix stored example events past each issue's six; they " +
            "take space and are never shown. This deletes them (events written in the last ten " +
            "minutes are left alone). `dryRun: true` only counts.",
          security: [{ adminToken: [] }],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    dryRun: { type: "boolean", default: false },
                    orgId: { type: "string", description: "One organization only." },
                  },
                },
                example: { dryRun: true },
              },
            },
          },
          responses: {
            "200": json(
              {
                type: "object",
                required: ["dryRun", "total", "orgs"],
                properties: {
                  dryRun: { type: "boolean" },
                  total: { type: "integer" },
                  orgs: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: { orgId: { type: "string" }, events: { type: "integer" } },
                    },
                  },
                },
              },
              "Counted, or deleted.",
            ),
            "401": adminUnauthorized,
            "404": errorResponse(
              "No such organization, or admin routes are disabled.",
              "no such org",
            ),
          },
        },
      },
      "/admin/events": {
        get: {
          tags: ["Admin"],
          operationId: "listAdminEvents",
          summary: "The admin change history",
          description: "Changes made through the admin routes, newest first.",
          security: [{ adminToken: [] }],
          parameters: [
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
            },
          ],
          responses: {
            "200": json(
              {
                type: "object",
                required: ["events"],
                properties: {
                  events: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["at", "action"],
                      properties: {
                        at: { type: "string", format: "date-time" },
                        action: {
                          type: "string",
                          example: "key.revoked",
                          description:
                            "org.created, org.renamed, org.retention_changed, org.disabled, " +
                            "org.enabled, key.created, key.revoked or events.cleaned_up.",
                        },
                        orgId: { type: "string" },
                        detail: { type: "string" },
                      },
                    },
                  },
                },
              },
              "The history.",
            ),
            "401": adminUnauthorized,
            "404": adminDisabled,
          },
        },
      },
      "/internal/alerts/run": {
        get: {
          tags: ["Internal"],
          operationId: "runAlerts",
          summary: "Send pending alert emails",
          description:
            "Sends every organization's pending alerts. Alerts normally go out right after the " +
            "ingest that created the issue; this catches any that had to wait (the hourly cap, a " +
            "failed send). For a scheduler: Vercel Cron (which calls it with `GET` and sends " +
            "`CRON_SECRET`), GitHub Actions, cron-job.org. Off (404) unless " +
            "`BUGBUSTER_CRON_SECRET` or `CRON_SECRET` is set.",
          security: [{ cronSecret: [] }],
          responses: {
            "200": json(
              {
                type: "object",
                required: ["configured", "orgs", "emails", "alerted", "errors"],
                properties: {
                  configured: {
                    type: "boolean",
                    description: "False when this backend can't send email; nothing was sent.",
                  },
                  orgs: { type: "integer", description: "Organizations with alerts on." },
                  emails: { type: "integer" },
                  alerted: { type: "integer", description: "Issues those emails covered." },
                  errors: { type: "integer", description: "Organizations whose send failed." },
                },
              },
              "What was sent.",
            ),
            "401": errorResponse("Missing or wrong cron secret.", "invalid cron secret"),
            "404": errorResponse("No cron secret is configured.", "not found"),
            "429": errorResponse(
              "More than 10 calls in a minute from this address. Wait for the minute to pass.",
              "Too Many Requests",
            ),
          },
        },
        post: {
          tags: ["Internal"],
          operationId: "runAlertsPost",
          summary: "Send pending alert emails",
          description:
            "Sends every organization's pending alerts. Alerts normally go out right after the " +
            "ingest that created the issue; this catches any that had to wait (the hourly cap, a " +
            "failed send). For a scheduler: Vercel Cron (which calls it with `GET` and sends " +
            "`CRON_SECRET`), GitHub Actions, cron-job.org. Off (404) unless " +
            "`BUGBUSTER_CRON_SECRET` or `CRON_SECRET` is set.",
          security: [{ cronSecret: [] }],
          responses: {
            "200": json(
              {
                type: "object",
                required: ["configured", "orgs", "emails", "alerted", "errors"],
                properties: {
                  configured: {
                    type: "boolean",
                    description: "False when this backend can't send email; nothing was sent.",
                  },
                  orgs: { type: "integer", description: "Organizations with alerts on." },
                  emails: { type: "integer" },
                  alerted: { type: "integer", description: "Issues those emails covered." },
                  errors: { type: "integer", description: "Organizations whose send failed." },
                },
              },
              "What was sent.",
            ),
            "401": errorResponse("Missing or wrong cron secret.", "invalid cron secret"),
            "404": errorResponse("No cron secret is configured.", "not found"),
            "429": errorResponse(
              "More than 10 calls in a minute from this address. Wait for the minute to pass.",
              "Too Many Requests",
            ),
          },
        },
      },
      "/internal/logs/archive": Object.fromEntries(
        (["get", "post"] as const).map((method) => [
          method,
          {
            tags: ["Internal"],
            operationId: method === "get" ? "archiveLogs" : "archiveLogsPost",
            summary: "Archive expired log lines to S3",
            description:
              "Uploads every organization's log lines that are past its retention to S3, one " +
              "gzipped NDJSON object per organization and UTC hour, and deletes them from MongoDB " +
              "once the upload has completed. Stops starting new hours after about 200 seconds; " +
              "`done: false` means lines are left for the next call. For a scheduler, like " +
              "`/internal/alerts/run`. Off (404) unless `BUGBUSTER_CRON_SECRET` or `CRON_SECRET` " +
              "is set; does nothing (`configured: false`) unless `BUGBUSTER_LOG_ARCHIVE_S3_BUCKET` " +
              "is set.",
            security: [{ cronSecret: [] }],
            responses: {
              "200": json(
                {
                  type: "object",
                  required: ["configured", "orgs", "hours", "lines", "errors", "done"],
                  properties: {
                    configured: {
                      type: "boolean",
                      description: "False when this backend has no S3 archive; nothing was done.",
                    },
                    orgs: {
                      type: "integer",
                      description: "Organizations that had lines archived.",
                    },
                    hours: { type: "integer", description: "Hours of lines archived." },
                    lines: { type: "integer", description: "Lines archived and deleted." },
                    errors: {
                      type: "array",
                      description: "Organizations whose archive failed; their lines are kept.",
                      items: {
                        type: "object",
                        required: ["orgId", "message"],
                        properties: { orgId: { type: "string" }, message: { type: "string" } },
                      },
                    },
                    done: {
                      type: "boolean",
                      description:
                        "False when the call ran out of time with lines still to archive.",
                    },
                  },
                },
                "What was archived.",
              ),
              "401": errorResponse("Missing or wrong cron secret.", "invalid cron secret"),
              "404": errorResponse("No cron secret is configured.", "not found"),
              "429": errorResponse(
                "More than 10 calls in a minute from this address. Wait for the minute to pass.",
                "Too Many Requests",
              ),
            },
          },
        ]),
      ),
      "/admin": {
        get: {
          tags: ["Admin"],
          operationId: "getAdminPage",
          summary: "The admin page",
          description:
            "A web page to manage organizations, keys and storage, signed in with the admin " +
            "token. Answers `404` when no admin token is configured.",
          security: [],
          responses: {
            "200": {
              description: "An HTML page.",
              content: { "text/html": { schema: { type: "string" } } },
            },
            "404": adminDisabled,
          },
        },
      },
      "/admin/storage": {
        get: {
          tags: ["Admin"],
          operationId: "getStorageReport",
          summary: "How much each organization stores",
          description:
            "Per organization: documents, data size, size on disk and index size for logs, " +
            "grouped request logs (routes), issues, example events and cause links; the compressor each uses; log lines received per day for the last " +
            "7 days with their estimated size; and how many stored example events no issue " +
            "references (removed by `pnpm --filter @bugbusterhq/backend cleanup-events`). " +
            "Largest organization first. Read-only.",
          security: [{ adminToken: [] }],
          parameters: [
            {
              name: "orgId",
              in: "query",
              required: false,
              description: "Report on this organization only.",
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": json(ref("StorageReport"), "The report."),
            "401": errorResponse("Missing or wrong admin token.", "invalid admin token"),
            "404": errorResponse(
              "No such organization, or admin routes are disabled.",
              "no such org",
            ),
          },
        },
      },
      "/openapi.json": {
        get: {
          tags: ["Meta"],
          operationId: "getOpenApi",
          summary: "This API description (OpenAPI 3.1)",
          security: [],
          responses: { "200": json({ type: "object" }, "The OpenAPI document.") },
        },
      },
      "/docs": {
        get: {
          tags: ["Meta"],
          operationId: "getDocs",
          summary: "Interactive API docs (Swagger UI)",
          security: [],
          responses: {
            "200": {
              description: "An HTML page.",
              content: { "text/html": { schema: { type: "string" } } },
            },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        adminToken: {
          type: "http",
          scheme: "bearer",
          description: "The backend's BUGBUSTER_ADMIN_TOKEN. Only for admin routes.",
        },
        cronSecret: {
          type: "http",
          scheme: "bearer",
          description: "The backend's BUGBUSTER_CRON_SECRET (or CRON_SECRET on Vercel).",
        },
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Your organization's API key.",
        },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: { error: { type: "string" } },
        },
        Issue: {
          description:
            "One folded error. `fidelity.isExact` is false when sampling was applied, i.e. " +
            "`count` is a weighted estimate rather than an exact count.",
          allOf: [
            schemaOf(IssueSchema),
            {
              type: "object",
              required: ["fidelity"],
              properties: {
                fidelity: {
                  type: "object",
                  required: ["isExact", "adjustedCount"],
                  properties: {
                    isExact: { type: "boolean" },
                    adjustedCount: { type: "number" },
                  },
                },
              },
            },
          ],
        },
        Event: {
          description: "One complete example event (exemplar) kept for an issue.",
          ...schemaOf(BugBusterEventSchema),
        },
        CauseEntry: {
          type: "object",
          required: ["issue", "count", "share"],
          properties: {
            issue: ref("Issue"),
            count: { type: "integer", description: "Occurrences of the effect after the cause." },
            share: { type: "number", minimum: 0, maximum: 1 },
          },
        },
        LogEntry: { description: "One application log line.", ...schemaOf(LogEntrySchema) },
        HostMetricsPoint: {
          type: "object",
          description:
            "One host over one step (a minute or more): each gauge as `{ min, avg, max }`. The " +
            "groups are null for a step the host did not report in.",
          required: ["t", "samples", "uptimeSeconds", "cpu", "memory", "disks", "agent"],
          properties: {
            t: { type: "string", format: "date-time", description: "Start of the step." },
            samples: {
              type: "integer",
              description: "Readings the step was made from (4 per minute); 0 when none.",
            },
            uptimeSeconds: {
              type: ["number", "null"],
              description: "Seconds since the host booted, at the end of the step.",
            },
            cpu: nullable(schemaOf(HostMetricsSchema.shape.cpu)),
            memory: nullable(schemaOf(HostMetricsSchema.shape.memory)),
            disks: schemaOf(HostMetricsSchema.shape.disks),
            agent: nullable(schemaOf(HostMetricsSchema.shape.agent)),
          },
        },
        RouteSummary: {
          type: "object",
          description: "One route's requests over the queried range.",
          required: [
            "service",
            "environment",
            "method",
            "route",
            "requests",
            "statusCounts",
            "serverErrors",
            "errorRate",
            "latencyMs",
          ],
          properties: {
            service: { type: "string" },
            environment: { type: "string" },
            method: { type: "string", example: "GET" },
            route: {
              type: "string",
              description:
                "The route template, e.g. `/orders/:id`. `<unmatched>` for requests no route " +
                "matched; `<other>` for routes past the SDK's per-window cap.",
            },
            requests: { type: "integer" },
            statusCounts: {
              type: "object",
              additionalProperties: { type: "integer" },
              description: "Requests per HTTP status code.",
              example: { "200": 1180, "404": 12, "503": 3 },
            },
            serverErrors: { type: "integer", description: "Requests answered with a 5xx." },
            errorRate: { type: "number", minimum: 0, maximum: 1, description: "5xx / requests." },
            latencyMs: {
              type: "object",
              description:
                "Milliseconds; null when no request had a duration. Percentiles within about 9%.",
              required: ["p50", "p95", "p99", "max", "avg"],
              properties: {
                p50: { type: ["number", "null"] },
                p95: { type: ["number", "null"] },
                p99: { type: ["number", "null"] },
                max: { type: ["number", "null"] },
                avg: { type: ["number", "null"] },
              },
            },
          },
        },
        EnvelopeItem: {
          description: "One line of an ingest body.",
          ...schemaOf(EnvelopeItemSchema),
        },
        SampleDirective: schemaOf(SampleDirectiveSchema),
        ApiKeyInfo: {
          type: "object",
          required: ["keyId", "orgId", "name", "createdAt"],
          properties: {
            keyId: { type: "string" },
            orgId: { type: "string" },
            name: { type: "string" },
            createdAt: { type: "string", format: "date-time" },
            lastUsedAt: {
              type: "string",
              format: "date-time",
              description: "Updated at most about once an hour.",
            },
            revokedAt: { type: "string", format: "date-time" },
          },
        },
        AdminOrg: {
          type: "object",
          required: [
            "orgId",
            "name",
            "dbName",
            "createdAt",
            "disabled",
            "logRetentionDays",
            "retentionOverridden",
            "keys",
            "alerts",
          ],
          properties: {
            orgId: { type: "string" },
            name: { type: "string" },
            dbName: { type: "string" },
            createdAt: { type: "string", format: "date-time" },
            disabled: { type: "boolean" },
            disabledAt: { type: "string", format: "date-time" },
            logRetentionDays: { type: "integer", description: "The retention in effect." },
            retentionOverridden: {
              type: "boolean",
              description: "False when the backend's default applies.",
            },
            keys: { type: "array", items: ref("ApiKeyInfo") },
            alerts: ref("AdminOrgAlerts"),
          },
        },
        AdminOrgAlerts: {
          type: "object",
          required: [
            "enabled",
            "recipients",
            "services",
            "environments",
            "includeStack",
            "spikes",
            "sentLastHour",
          ],
          properties: {
            enabled: { type: "boolean" },
            recipients: { type: "array", items: { type: "string", format: "email" } },
            services: { type: "array", items: { type: "string" }, description: "Empty = all." },
            environments: {
              type: "array",
              items: { type: "string" },
              description: "Empty = all.",
            },
            includeStack: { type: "boolean" },
            spikes: { type: "boolean", description: "Whether spikes of known errors alert." },
            since: {
              type: "string",
              format: "date-time",
              description: "When alerts were switched on; older issues never alert.",
            },
            sentLastHour: { type: "integer" },
            lastSentAt: { type: "string", format: "date-time" },
            lastError: { type: "string", description: "Why the last send failed, if it did." },
            lastErrorAt: { type: "string", format: "date-time" },
          },
        },
        StorageReport: {
          type: "object",
          required: ["generatedAt", "defaultLogRetentionDays", "totalBytes", "orgs"],
          properties: {
            generatedAt: { type: "string", format: "date-time" },
            defaultLogRetentionDays: { type: "integer" },
            totalBytes: { type: "integer", description: "Disk used by every organization listed." },
            orgs: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  orgId: { type: "string" },
                  name: { type: "string" },
                  dbName: { type: "string" },
                  logRetentionDays: { type: "integer" },
                  retentionOverridden: { type: "boolean" },
                  collections: {
                    type: "object",
                    properties: {
                      logs: collectionStorageSchema,
                      routes: collectionStorageSchema,
                      metrics: collectionStorageSchema,
                      issues: collectionStorageSchema,
                      events: collectionStorageSchema,
                    },
                  },
                  totalBytes: { type: "integer", description: "Disk plus index bytes." },
                  logsPerDay: {
                    type: "array",
                    description: "Last 7 UTC days, oldest first.",
                    items: {
                      type: "object",
                      properties: {
                        date: { type: "string", format: "date" },
                        lines: { type: "integer" },
                        estimatedBytes: { type: "integer" },
                      },
                    },
                  },
                  unreferencedEvents: { type: "integer" },
                },
              },
            },
          },
        },
      },
    },
  };
}

/** Swagger UI, loaded from a pinned CDN build, pointed at this server's own /openapi.json. */
export const SWAGGER_UI_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>BugBuster API</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui.css">
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui-bundle.js"></script>
  <script>
    window.ui = SwaggerUIBundle({
      url: "./openapi.json",
      dom_id: "#swagger-ui",
      persistAuthorization: true,
      tryItOutEnabled: true,
    });
  </script>
</body>
</html>
`;
