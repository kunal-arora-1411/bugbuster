import type { Readable } from "node:stream";
import type { S3Client } from "@aws-sdk/client-s3";
import type { BackendConfig } from "@bugbusterhq/types";
import type { ArchiveSink } from "./log-archiver.js";

type S3ArchiveConfig = NonNullable<BackendConfig["logArchive"]>;

/**
 * Stores archived hours in S3 (or an S3-compatible store). A multipart upload streams the gzipped
 * hour in parts, so memory stays at a few parts however large the hour is. `done()` resolves only
 * after S3 has completed the upload, which is what the archiver waits for before deleting.
 *
 * The AWS SDK is loaded on the first upload, not at startup: a backend that never archives
 * does not pay for it.
 *
 * With a custom endpoint (Cloudflare R2, MinIO, B2), checksums are only sent where the API
 * requires them. Since 3.729 the SDK adds its own to every upload by default, which S3-compatible
 * stores do not all accept; Cloudflare's R2 docs ask for exactly this setting.
 */
export class S3ArchiveSink implements ArchiveSink {
  private client: S3Client | undefined;

  constructor(private readonly config: S3ArchiveConfig) {}

  private async s3(): Promise<S3Client> {
    if (this.client) return this.client;
    const { S3Client } = await import("@aws-sdk/client-s3");
    const c = this.config;
    this.client = new S3Client({
      region: c.region,
      ...(c.endpoint !== undefined
        ? {
            endpoint: c.endpoint,
            requestChecksumCalculation: "WHEN_REQUIRED" as const,
            responseChecksumValidation: "WHEN_REQUIRED" as const,
          }
        : {}),
      forcePathStyle: c.forcePathStyle,
      ...(c.accessKeyId !== undefined && c.secretAccessKey !== undefined
        ? { credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey } }
        : {}),
    });
    return this.client;
  }

  async put(key: string, body: Readable): Promise<void> {
    const client = await this.s3();
    const { Upload } = await import("@aws-sdk/lib-storage");
    await new Upload({
      client,
      params: {
        Bucket: this.config.bucket,
        Key: key,
        Body: body,
        ContentType: "application/gzip",
      },
    }).done();
  }
}
