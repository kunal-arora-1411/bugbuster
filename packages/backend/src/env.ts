import { BackendConfigSchema, type BackendConfig } from "@bugbusterhq/types";

/**
 * Reads BUGBUSTER_LOG_RETENTION_DAYS. Shared by every entry point (src/index.ts, app.ts) so they
 * cannot drift apart.
 *
 * Set-but-blank counts as unset: docker-compose and hosting dashboards routinely define a variable
 * with an empty value, and `Number("") === 0` — which means "keep forever" and would make the
 * backend DROP the TTL index, letting the logs collection grow without bound. A blank value falls
 * through to the schema default instead. Anything else non-numeric becomes NaN, which the config
 * schema rejects at startup — loudly, rather than guessing.
 */
export function parseLogRetentionDays(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  return Number(raw);
}

/**
 * Reads BUGBUSTER_ADMIN_TOKEN. Blank counts as unset for the same reason as above — and here unset
 * is the safe direction: it disables the admin routes instead of accepting an empty token.
 */
export function parseAdminToken(raw: string | undefined): string | undefined {
  return raw === undefined || raw.trim() === "" ? undefined : raw.trim();
}

const blank = (raw: string | undefined) =>
  raw === undefined || raw.trim() === "" ? undefined : raw.trim();

/**
 * Reads the email alert settings: BUGBUSTER_BREVO_API_KEY turns alerts on, BUGBUSTER_ALERTS_FROM
 * is the sender (verified in Brevo), and BUGBUSTER_ALERTS_FROM_NAME, BUGBUSTER_DASHBOARD_URL and
 * BUGBUSTER_ALERTS_MAX_PER_HOUR are optional.
 *
 * Unlike the settings above, a mistake here does not stop the backend: alerts are optional, so a
 * bad sender address turns alerts off (and says why) rather than taking ingest down with it.
 */
export function parseAlertsConfig(
  env: Record<string, string | undefined>,
  warn: (message: string) => void = console.error,
): BackendConfig["alerts"] {
  const brevoApiKey = blank(env.BUGBUSTER_BREVO_API_KEY);
  if (!brevoApiKey) return undefined;
  const maxPerHour = blank(env.BUGBUSTER_ALERTS_MAX_PER_HOUR);
  const parsed = BackendConfigSchema.shape.alerts.safeParse({
    brevoApiKey,
    from: blank(env.BUGBUSTER_ALERTS_FROM),
    fromName: blank(env.BUGBUSTER_ALERTS_FROM_NAME),
    dashboardUrl: blank(env.BUGBUSTER_DASHBOARD_URL),
    maxEmailsPerHour: maxPerHour === undefined ? undefined : Number(maxPerHour),
  });
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `${i.path.join(".") || "alerts"}: ${i.message}`)
      .join("; ");
    warn(`Email alerts are off: the alert settings are not valid (${problems}).`);
    return undefined;
  }
  return parsed.data;
}

/**
 * Reads the S3 log archive settings. BUGBUSTER_LOG_ARCHIVE_S3_BUCKET turns archiving on; with it,
 * BUGBUSTER_LOG_ARCHIVE_S3_REGION is required, and BUGBUSTER_LOG_ARCHIVE_S3_PREFIX,
 * BUGBUSTER_LOG_ARCHIVE_S3_ENDPOINT, BUGBUSTER_LOG_ARCHIVE_S3_FORCE_PATH_STYLE,
 * BUGBUSTER_LOG_ARCHIVE_S3_ACCESS_KEY_ID / _SECRET_ACCESS_KEY and BUGBUSTER_LOG_ARCHIVE_GRACE_DAYS
 * are optional. The keys have their own names so they never clash with an AWS_ACCESS_KEY_ID meant for something else; without
 * them, the AWS SDK's default credential chain is used.
 *
 * Unlike alerts, a mistake here is NOT turned into "off": archiving off means the TTL index deletes
 * lines at the retention without uploading them, which is the data loss archiving exists to avoid.
 * The values are returned as given, and the config schema rejects bad ones at startup.
 */
export function parseLogArchiveConfig(
  env: Record<string, string | undefined>,
): Record<string, unknown> | undefined {
  const bucket = blank(env.BUGBUSTER_LOG_ARCHIVE_S3_BUCKET);
  if (bucket === undefined) return undefined;
  const graceDays = blank(env.BUGBUSTER_LOG_ARCHIVE_GRACE_DAYS);
  const pathStyle = blank(env.BUGBUSTER_LOG_ARCHIVE_S3_FORCE_PATH_STYLE);
  return {
    bucket,
    region: blank(env.BUGBUSTER_LOG_ARCHIVE_S3_REGION),
    prefix: blank(env.BUGBUSTER_LOG_ARCHIVE_S3_PREFIX),
    endpoint: blank(env.BUGBUSTER_LOG_ARCHIVE_S3_ENDPOINT),
    forcePathStyle: pathStyle === undefined ? undefined : pathStyle.toLowerCase() === "true",
    accessKeyId: blank(env.BUGBUSTER_LOG_ARCHIVE_S3_ACCESS_KEY_ID),
    secretAccessKey: blank(env.BUGBUSTER_LOG_ARCHIVE_S3_SECRET_ACCESS_KEY),
    graceDays: graceDays === undefined ? undefined : Number(graceDays),
  };
}

/**
 * Reads the secret for the scheduler routes (/internal/alerts/run, /internal/logs/archive):
 * BUGBUSTER_CRON_SECRET, or CRON_SECRET, the name earlier deployments used.
 * Too short turns the routes off, with a warning.
 */
export function parseCronSecret(
  env: Record<string, string | undefined>,
  warn: (message: string) => void = console.error,
): string | undefined {
  const secret = blank(env.BUGBUSTER_CRON_SECRET) ?? blank(env.CRON_SECRET);
  if (secret === undefined) return undefined;
  if (!BackendConfigSchema.shape.cronSecret.safeParse(secret).success) {
    warn("The cron routes are off: their secret must be at least 16 characters.");
    return undefined;
  }
  return secret;
}
