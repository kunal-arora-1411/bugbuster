import { randomUUID } from "node:crypto";
import type { ServiceContext } from "@bugbusterhq/types";
import type { RawCapture } from "../raw-capture.js";
import { parseStack } from "./stack.js";
import { computeFingerprint } from "./fingerprint.js";
import { redactString } from "./redact.js";
import { lazyEvent, type FoldTable, type FoldRecordInput } from "./fold.js";
import { StackCache } from "./stack-cache.js";

export interface PipelineDeps {
  foldTable: FoldTable;
  /**
   * Fingerprints already computed for an error while the request was still running (to name it
   * in an X-BB-Cause response header — see fingerprintOfError). Reused here so that work is moved
   * earlier, never done twice.
   */
  fingerprintCache?: WeakMap<Error, string>;
  /**
   * Fingerprint and top frame per stack, so an error repeated from the same place is parsed and
   * hashed once. Must be built for `serviceContext.name`. Without one, every error is worked out
   * from scratch (the same result, at the cost of a parse and a hash each).
   */
  stackCache?: StackCache;
  seenFingerprints: Set<string>;
  /** Populated (not read) here — fingerprints that became new during THIS processing pass. */
  newFingerprintsThisFlush: Set<string>;
  serviceContext: ServiceContext;
  /** Release from `init({ release })`, used when a capture has no per-call `release`. */
  defaultRelease?: string;
}

/**
 * One raw capture, folded: fingerprinted (from the stack cache when the stack has been seen) and
 * counted in the fold table. This is the off-hot-path work ingest-pipeline.md §3.2 describes as
 * belonging to a worker. See packages/sdk-node/README.md's "Known simplifications" for why v1 runs
 * this deferred-but-same-thread rather than in a literal node:worker_threads Worker.
 *
 * The occurrence's full event (redacted message and stack, ids, timestamp) is built only if the
 * fold table keeps it as an example — at most a handful per issue per flush window.
 */
export function processCapture(raw: RawCapture, deps: PipelineDeps): void {
  const errorType = raw.error?.name ?? (raw.kind === "message" ? "Message" : "Error");
  // Read now, not when the event is built: the caller may change the error after capturing it.
  const stack = raw.error?.stack;
  const message = raw.error?.message;
  const stackCache = deps.stackCache ?? new StackCache(deps.serviceContext.name);
  const info = stackCache.lookup(errorType, stack);
  const fingerprint =
    (raw.error ? deps.fingerprintCache?.get(raw.error) : undefined) ?? info.fingerprint;

  const isNewFingerprint = !deps.seenFingerprints.has(fingerprint);
  if (isNewFingerprint) {
    deps.seenFingerprints.add(fingerprint);
    deps.newFingerprintsThisFlush.add(fingerprint);
  }

  const causedBy = raw.causedBy && raw.causedBy !== fingerprint ? raw.causedBy : undefined;
  const service = deps.serviceContext;

  const event = lazyEvent(raw.timestampMs, service.name, () => ({
    eventId: randomUUID(),
    fingerprint,
    exemplarRole: "first", // overwritten by FoldTable.drain()'s real role assignment
    timestamp: new Date(raw.timestampMs).toISOString(),
    type: raw.kind === "exception" ? "exception" : "message",
    trace: raw.context
      ? {
          traceId: raw.context.traceId,
          spanId: raw.context.spanId,
          parentSpanId: raw.context.parentSpanId,
        }
      : { traceId: randomUUID(), spanId: randomUUID() },
    service,
    source: info.source,
    error:
      raw.error !== undefined
        ? {
            type: errorType,
            message: redactString(message ?? ""),
            stacktrace: redactString(stack ?? ""),
          }
        : raw.message !== undefined
          ? { type: "Message", message: redactString(raw.message), stacktrace: "" }
          : undefined,
    ...(causedBy ? { causedBy } : {}),
  }));

  const input: FoldRecordInput = {
    fingerprint,
    isNewFingerprint,
    event,
    release: raw.release ?? deps.defaultRelease,
    causedBy,
  };
  deps.foldTable.record(input);
}

/**
 * The fingerprint an error will be folded under, computed now and remembered in `cache` — for
 * naming the error in an X-BB-Cause response header while its request is still being answered.
 * Produces exactly what processCapture would (same parse, same material). Pass the SDK's
 * `stackCache` (built for the same `service`) to share its work.
 */
export function fingerprintOfError(
  error: Error,
  service: string,
  cache: WeakMap<Error, string>,
  stackCache?: StackCache,
): string {
  const cached = cache.get(error);
  if (cached !== undefined) return cached;
  const errorType = error.name ?? "Error";
  const fingerprint = stackCache
    ? stackCache.lookup(errorType, error.stack).fingerprint
    : computeFingerprint({ errorType, frames: parseStack(error.stack), service });
  cache.set(error, fingerprint);
  return fingerprint;
}
