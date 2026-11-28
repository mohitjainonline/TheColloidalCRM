import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { Config } from '@crm/shared';

/**
 * StoragePort: the app only knows relative `storage_key`s (stored in files.storage_key).
 * Switch local disk -> MinIO/S3/R2 by config only; no code or DB change.
 * Keys should be tenant-prefixed: `<tenantId>/<uuid>`.
 */
export interface StoragePort {
  put(key: string, body: Buffer, contentType?: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

export class LocalDiskStorage implements StoragePort {
  private readonly root: string;
  constructor(root: string) {
    this.root = resolve(root);
  }
  private path(key: string): string {
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new Error('Invalid storage key'); // path traversal guard
    return p;
  }
  async put(key: string, body: Buffer): Promise<void> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body);
  }
  get(key: string): Promise<Buffer> {
    return readFile(this.path(key));
  }
  delete(key: string): Promise<void> {
    return rm(this.path(key), { force: true });
  }
}

export class S3Storage implements StoragePort {
  private readonly s3: S3Client;
  constructor(private readonly bucket: string, opts: { endpoint?: string; region: string; accessKey?: string; secretKey?: string }) {
    this.s3 = new S3Client({
      region: opts.region,
      endpoint: opts.endpoint,
      forcePathStyle: !!opts.endpoint, // MinIO / R2 style
      credentials: opts.accessKey && opts.secretKey ? { accessKeyId: opts.accessKey, secretAccessKey: opts.secretKey } : undefined
    });
  }
  async put(key: string, body: Buffer, contentType?: string): Promise<void> {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }
  async get(key: string): Promise<Buffer> {
    const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const chunks: Buffer[] = [];
    for await (const c of res.Body as Readable) chunks.push(Buffer.from(c));
    return Buffer.concat(chunks);
  }
  async delete(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

export function createStorage(cfg: Config): StoragePort {
  if (cfg.STORAGE_DRIVER === 's3') {
    return new S3Storage(cfg.S3_BUCKET, {
      endpoint: cfg.S3_ENDPOINT,
      region: cfg.S3_REGION,
      accessKey: cfg.S3_ACCESS_KEY,
      secretKey: cfg.S3_SECRET_KEY
    });
  }
  return new LocalDiskStorage(cfg.STORAGE_LOCAL_PATH);
}

/** QueuePort: pg-boss today; swap for RabbitMQ/SQS later behind the same interface. */
export interface QueuePort {
  publish(queue: string, data: Record<string, unknown> & { tenantId: string }, opts?: { singletonKey?: string }): Promise<void>;
}
