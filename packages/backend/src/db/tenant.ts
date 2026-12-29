import type { Db, MongoClient } from "mongodb";
import { ensureIssuesIndexes } from "./collections/issues.js";
import { ensureIssueLinksIndexes } from "./collections/issue-links.js";
import { ensureEventsIndexes } from "./collections/events.js";
import { ensureDeploysIndexes } from "./collections/deploys.js";
import { ensureLogsIndexes, ensureRetentionIndex } from "./collections/logs.js";
import { ensureRoutesIndexes, ensureRoutesRetentionIndex } from "./collections/routes.js";
import { ensureMetricsIndexes } from "./collections/metrics.js";
import { DEFAULT_LOG_RETENTION_DAYS } from "@bugbusterhq/types";

/**
 * Resolves a `dbName` (already looked up via ControlDb — never a raw org name or API key) to a
 * `Db` handle scoped to exactly that database. This is the structural half of tenant isolation:
 * every collection call downstream operates on THIS handle, which is bound to one database name
 * and cannot be redirected to another — there is no shared-collection query path that a filter
 * could be forgotten from, because there is no shared collection.
 */
export class TenantDbResolver {
  private readonly ensuredIndexes = new Set<string>();

  private readonly logRetentionDays: number;

  /** Set when logs are archived to S3 (see archive/log-archiver.ts): the TTL's extra days. */
  private readonly logArchiveGraceDays: number | undefined;

  constructor(
    private readonly client: MongoClient,
    options: { logRetentionDays?: number; logArchiveGraceDays?: number } = {},
  ) {
    this.logRetentionDays = options.logRetentionDays ?? DEFAULT_LOG_RETENTION_DAYS;
    this.logArchiveGraceDays = options.logArchiveGraceDays;
  }

  /** The retention that applies to an org: its own override, else the backend's default. */
  retentionFor(org: { logRetentionDays?: number }): number {
    return org.logRetentionDays ?? this.logRetentionDays;
  }

  /**
   * When the logs TTL index deletes a line. Without archiving, at the retention. With archiving,
   * the archiver deletes each line once it is in S3, and the TTL is only a backstop `graceDays`
   * later — so an archiver that fails for a while delays deletion instead of losing lines, and one
   * that never runs still cannot let the database fill up. 0 (keep forever) stays 0.
   */
  logsTtlDays(org: { logRetentionDays?: number }): number {
    const days = this.retentionFor(org);
    if (days <= 0 || this.logArchiveGraceDays === undefined) return days;
    return days + this.logArchiveGraceDays;
  }

  /**
   * `org.logRetentionDays` is the org's own override (from its control record), when it has one.
   * Indexes are ensured once per database per process; a later retention change is applied
   * explicitly with applyLogRetention, which changes the TTL index for every process at once.
   */
  async forOrgDb(dbName: string, org: { logRetentionDays?: number } = {}): Promise<Db> {
    const db = this.client.db(dbName);
    if (!this.ensuredIndexes.has(dbName)) {
      await Promise.all([
        ensureIssuesIndexes(db),
        ensureIssueLinksIndexes(db),
        ensureEventsIndexes(db),
        ensureDeploysIndexes(db),
        ensureLogsIndexes(db, { retentionDays: this.logsTtlDays(org) }),
        // Not archived to S3, so no grace days: request totals expire with the org's retention.
        ensureRoutesIndexes(db, { retentionDays: this.retentionFor(org) }),
        // Host metrics keep their own fixed retention (METRICS_RETENTION_DAYS), not the org's.
        ensureMetricsIndexes(db),
      ]);
      this.ensuredIndexes.add(dbName);
    }
    return db;
  }

  /**
   * Applies an org's (new) retention to its TTL indexes now, for every backend process: the log
   * lines and the grouped request logs (`routes`), which are request logs too and expire with them.
   */
  async applyLogRetention(dbName: string, org: { logRetentionDays?: number }): Promise<void> {
    const db = await this.forOrgDb(dbName, org);
    await Promise.all([
      ensureRetentionIndex(db, this.logsTtlDays(org)),
      ensureRoutesRetentionIndex(db, this.retentionFor(org)),
    ]);
  }
}
