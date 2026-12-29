import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Disk spool (ingest-pipeline.md §6.2/§7.2): allowed here because it's our process, not the
 * customer's — "disk spool default off in the SDK, on in the agent, with a hard byte cap and
 * TTL." Holds batches that failed to send so they survive an Agent restart, without becoming an
 * unbounded liability if the backend stays down for a long time.
 */
export interface SpoolOptions {
  dir: string;
  maxBytes: number;
  ttlMs: number;
  now?: () => number;
}

/** Items in an NDJSON batch: one per line. */
export function countItems(payload: Buffer): number {
  let n = 0;
  for (const byte of payload) if (byte === 0x0a) n++;
  return n;
}

export class DiskSpool {
  private readonly now: () => number;
  private droppedItemsTotal = 0;

  constructor(private readonly options: SpoolOptions) {
    this.now = options.now ?? Date.now;
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.options.dir, { recursive: true });
  }

  async write(payload: Buffer): Promise<void> {
    await this.ensureDir();
    await this.evictIfNeeded(payload.length);
    const filename = join(
      this.options.dir,
      `${this.now()}-${Math.random().toString(36).slice(2)}.ndjson`,
    );
    await writeFile(filename, payload);
  }

  /** Items the spool discarded since start: batches evicted by the byte cap or expired by the TTL. */
  get droppedItems(): number {
    return this.droppedItemsTotal;
  }

  /** Bytes currently held. 0 when the directory does not exist yet. */
  async sizeBytes(): Promise<number> {
    const files = await readdir(this.options.dir).catch(() => [] as string[]);
    const sizes = await Promise.all(
      files.map((file) =>
        stat(join(this.options.dir, file)).then(
          (info) => info.size,
          () => 0,
        ),
      ),
    );
    return sizes.reduce((sum, size) => sum + size, 0);
  }

  /**
   * The paths of every spooled batch still within its TTL, oldest first. Expired batches are
   * removed here and counted as dropped. Nothing else is removed: a batch stays on disk until
   * remove() is called for it after it has been delivered, so an Agent stopped partway through a
   * replay keeps every batch not yet sent.
   */
  async pending(): Promise<string[]> {
    const files = await readdir(this.options.dir).catch(() => [] as string[]);
    const entries: { path: string; mtimeMs: number }[] = [];
    for (const file of files) {
      const path = join(this.options.dir, file);
      const info = await stat(path).catch(() => undefined);
      if (!info) continue;
      if (this.now() - info.mtimeMs > this.options.ttlMs) {
        const payload = await readFile(path).catch(() => undefined);
        if (payload) this.droppedItemsTotal += countItems(payload);
        await rm(path, { force: true });
        continue;
      }
      entries.push({ path, mtimeMs: info.mtimeMs });
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.path < b.path ? -1 : 1));
    return entries.map((e) => e.path);
  }

  /** A batch listed by pending(); undefined if it is gone (evicted since). */
  async read(path: string): Promise<Buffer | undefined> {
    return readFile(path).catch(() => undefined);
  }

  /** Removes a batch that has been delivered. */
  async remove(path: string): Promise<void> {
    await rm(path, { force: true });
  }

  private async evictIfNeeded(incomingBytes: number): Promise<void> {
    const files = await readdir(this.options.dir);
    const entries = await Promise.all(
      files.map(async (file) => {
        const path = join(this.options.dir, file);
        const info = await stat(path).catch(() => undefined);
        return info ? { path, size: info.size, mtimeMs: info.mtimeMs } : undefined;
      }),
    );
    const valid = entries.filter((e): e is NonNullable<typeof e> => e !== undefined);
    valid.sort((a, b) => a.mtimeMs - b.mtimeMs); // oldest first

    let totalBytes = valid.reduce((sum, e) => sum + e.size, 0) + incomingBytes;
    for (const entry of valid) {
      if (totalBytes <= this.options.maxBytes) break;
      const evicted = await readFile(entry.path).catch(() => undefined);
      if (evicted) this.droppedItemsTotal += countItems(evicted);
      await rm(entry.path, { force: true });
      totalBytes -= entry.size;
    }
  }
}
