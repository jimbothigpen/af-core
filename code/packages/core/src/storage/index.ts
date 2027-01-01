import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getEnvBool, getEnvOrFile } from '../config/env.js';
import { noteLocalState } from '../config/localState.js';
import { HaTopologyError, resolveHaTopology } from '../db/topology.js';

export interface BlobStorageHealth {
  backend: 'local' | 's3';
  ok: boolean;
  latencyMs: number;
  bucket?: string;
  endpoint?: string;
  error?: string;
}

export interface BlobStorageProvider {
  readonly backend: 'local' | 's3';
  putObject(key: string, body: Buffer, contentType?: string): Promise<string>;
  getObject(key: string): Promise<Buffer | null>;
  deleteObject(key: string): Promise<void>;
  healthCheck(): Promise<BlobStorageHealth>;
  /**
   * Stores an object from a stream without buffering it whole. Consumes the
   * stream, and destroys it on failure. Optional so that existing custom
   * providers stay valid; both built-in providers implement it.
   */
  putObjectStream?(
    key: string,
    stream: Readable,
    contentType?: string,
    options?: PutObjectStreamOptions,
  ): Promise<string>;
  /**
   * Opens an object for reading, or resolves `null` when it is missing. The
   * caller must consume or destroy the returned stream.
   */
  getObjectStream?(key: string): Promise<Readable | null>;
}

export interface PutObjectStreamOptions {
  /**
   * Exact byte length of the stream. S3 needs it unless the stream is a
   * whole-file `fs.ReadStream`; local storage ignores it.
   */
  contentLength?: number;
}

export interface S3StorageConfig {
  enabled: boolean;
  endpoint: string;
  bucket: string;
  region: string;
  forcePathStyle: boolean;
  accessKey: string;
  secretKey: string;
}

export interface S3ClientLike {
  send(command: unknown): Promise<unknown>;
}

export interface S3StorageProviderOptions {
  client?: S3ClientLike;
  clientConfig?: S3ClientConfig;
}

export interface CreateBlobStorageOptions {
  /** Explicit S3 configuration; defaults to `resolveS3StorageConfig(env)`. */
  s3?: S3StorageConfig;
  /** Environment variables used when `s3` is omitted. */
  env?: NodeJS.ProcessEnv;
  /** Local directory used when falling back to local filesystem storage. */
  localDir?: string;
  /** Optional S3 client override (primarily for testing). */
  s3Client?: S3ClientLike;
  /**
   * Behaviour when `S3_ENABLED=true` but endpoint or bucket is missing:
   * `'error'` (default) throws an Error naming the missing settings;
   * `'local'` falls back to {@link LocalStorageProvider}.
   */
  onIncompleteS3?: 'error' | 'local';
}

/** Resolves S3 storage configuration from env / mounted secret files. */
export function resolveS3StorageConfig(env: NodeJS.ProcessEnv = process.env): S3StorageConfig {
  const endpoint = (getEnvOrFile('S3_ENDPOINT', env) ?? '').trim();
  const bucket = (getEnvOrFile('S3_BUCKET', env) ?? '').trim();
  const region = (getEnvOrFile('S3_REGION', env) ?? '').trim() || 'us-east-1';
  const forcePathStyle = getEnvBool('S3_FORCE_PATH_STYLE', true, env);
  const accessKey = (
    getEnvOrFile('S3_ACCESS_KEY', env) ||
    getEnvOrFile('S3_ACCESS_KEY_ID', env) ||
    ''
  ).trim();
  const secretKey = (
    getEnvOrFile('S3_SECRET_KEY', env) ||
    getEnvOrFile('S3_SECRET_ACCESS_KEY', env) ||
    ''
  ).trim();
  const enabled = getEnvBool('S3_ENABLED', false, env);

  return {
    enabled,
    endpoint,
    bucket,
    region,
    forcePathStyle,
    accessKey,
    secretKey,
  };
}

export class LocalStorageProvider implements BlobStorageProvider {
  readonly backend = 'local' as const;
  private readonly baseDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly missing: readonly string[];

  /** `env` decides whether local storage may be used; `missing` names the S3 settings in the refusal. */
  constructor(baseDir?: string, options: { env?: NodeJS.ProcessEnv; missing?: readonly string[] } = {}) {
    this.env = options.env ?? process.env;
    this.missing = options.missing ?? ['S3_ENABLED=true', 'S3_ENDPOINT', 'S3_BUCKET'];
    this.baseDir = path.resolve(
      baseDir || path.join(process.env.DATA_DIR || process.cwd(), 'data', 'blobs'),
    );
  }

  /**
   * Replicas do not share a local disk, so production HA refuses it at first use.
   * A single replica in production is warned.
   */
  private assertUsable(): void {
    if (this.env.NODE_ENV === 'production' && resolveHaTopology(this.env).required) {
      throw new HaTopologyError(`HA cannot keep blobs on local disk. Set ${this.missing.join(', ')}.`);
    }
    noteLocalState(this.env, 'blobs');
  }

  /**
   * Resolves a storage key within `baseDir` and rejects empty, absolute,
   * NUL-byte, or path-traversal keys.
   */
  resolvePath(key: string): string {
    if (!key || key.includes('\0')) {
      throw new Error('Invalid storage key');
    }
    const normalized = key.replace(/\\/g, '/');
    if (path.posix.isAbsolute(normalized)) {
      throw new Error(`Storage key escapes baseDir: ${key}`);
    }
    const base = path.resolve(this.baseDir);
    const target = path.resolve(base, normalized);
    const rel = path.relative(base, target);
    if (
      !rel ||
      rel === '.' ||
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    ) {
      throw new Error(`Storage key escapes baseDir: ${key}`);
    }
    return target;
  }

  async putObject(key: string, body: Buffer): Promise<string> {
    this.assertUsable();
    const target = this.resolvePath(key);
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(dir, `.tmp-${crypto.randomUUID()}`);
    try {
      fs.writeFileSync(tmpPath, body);
      fs.renameSync(tmpPath, target);
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure if temp file was not created or already removed
      }
      throw err;
    }
    return key;
  }

  async getObject(key: string): Promise<Buffer | null> {
    this.assertUsable();
    const target = this.resolvePath(key);
    try {
      return fs.readFileSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  async putObjectStream(key: string, stream: Readable): Promise<string> {
    let tmpPath: string | undefined;
    try {
      this.assertUsable();
      const target = this.resolvePath(key);
      const dir = path.dirname(target);
      fs.mkdirSync(dir, { recursive: true });
      tmpPath = path.join(dir, `.tmp-${crypto.randomUUID()}`);
      await pipeline(stream, fs.createWriteStream(tmpPath, { flags: 'wx' }));
      fs.renameSync(tmpPath, target);
    } catch (err) {
      stream.destroy();
      if (tmpPath) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup failure if temp file was not created or already removed
        }
      }
      throw err;
    }
    return key;
  }

  async getObjectStream(key: string): Promise<Readable | null> {
    this.assertUsable();
    const target = this.resolvePath(key);
    let fd: number;
    try {
      // Open now so that a missing file resolves to null instead of a later stream error
      fd = fs.openSync(target, 'r');
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        return null;
      }
      throw err;
    }
    let isDir = false;
    try {
      isDir = fs.fstatSync(fd).isDirectory();
    } catch (err) {
      fs.closeSync(fd);
      throw err;
    }
    if (isDir) {
      fs.closeSync(fd);
      throw Object.assign(new Error(`EISDIR: storage key is a directory: ${key}`), {
        code: 'EISDIR',
      });
    }
    return fs.createReadStream(target, { fd });
  }

  async deleteObject(key: string): Promise<void> {
    this.assertUsable();
    const target = this.resolvePath(key);
    try {
      fs.unlinkSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        return;
      }
      throw err;
    }
  }

  async healthCheck(): Promise<BlobStorageHealth> {
    const start = Date.now();
    try {
      this.assertUsable();
      fs.mkdirSync(this.baseDir, { recursive: true });
      return {
        backend: 'local',
        ok: true,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      return {
        backend: 'local',
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export class S3StorageProvider implements BlobStorageProvider {
  readonly backend = 's3' as const;
  private readonly client: S3ClientLike;
  private readonly cfg: S3StorageConfig;

  constructor(cfg: S3StorageConfig, options: S3StorageProviderOptions = {}) {
    this.cfg = cfg;
    this.client =
      options.client ??
      new S3Client({
        region: cfg.region || 'us-east-1',
        endpoint: cfg.endpoint || undefined,
        forcePathStyle: cfg.forcePathStyle !== false,
        credentials:
          cfg.accessKey && cfg.secretKey
            ? {
                accessKeyId: cfg.accessKey,
                secretAccessKey: cfg.secretKey,
              }
            : undefined,
        ...options.clientConfig,
      });
  }

  async putObject(
    key: string,
    body: Buffer,
    contentType = 'application/octet-stream',
  ): Promise<string> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
    return key;
  }

  async getObject(key: string): Promise<Buffer | null> {
    try {
      const res = (await this.client.send(
        new GetObjectCommand({
          Bucket: this.cfg.bucket,
          Key: key,
        }),
      )) as { Body?: { transformToByteArray(): Promise<Uint8Array> } } | undefined;
      if (!res?.Body) return null;
      const bytes = await res.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (err: unknown) {
      const errorObj = err as { name?: string } | null;
      if (errorObj?.name === 'NoSuchKey') {
        return null;
      }
      throw err;
    }
  }

  async putObjectStream(
    key: string,
    stream: Readable,
    contentType = 'application/octet-stream',
    options: PutObjectStreamOptions = {},
  ): Promise<string> {
    try {
      // The SDK reads the length from `path` on file streams; otherwise it fails obscurely
      if (options.contentLength === undefined && !('path' in stream)) {
        throw new Error('S3 putObjectStream needs options.contentLength for a non-file stream');
      }
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.cfg.bucket,
          Key: key,
          Body: stream,
          ContentType: contentType,
          ContentLength: options.contentLength,
        }),
      );
    } catch (err) {
      stream.destroy();
      throw err;
    }
    return key;
  }

  async getObjectStream(key: string): Promise<Readable | null> {
    try {
      const res = (await this.client.send(
        new GetObjectCommand({
          Bucket: this.cfg.bucket,
          Key: key,
        }),
      )) as { Body?: Readable } | undefined;
      return res?.Body ?? null;
    } catch (err: unknown) {
      if ((err as { name?: string } | null)?.name === 'NoSuchKey') {
        return null;
      }
      throw err;
    }
  }

  async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
      }),
    );
  }

  async healthCheck(): Promise<BlobStorageHealth> {
    const start = Date.now();
    try {
      await this.client.send(
        new HeadBucketCommand({
          Bucket: this.cfg.bucket,
        }),
      );
      return {
        backend: 's3',
        ok: true,
        latencyMs: Date.now() - start,
        bucket: this.cfg.bucket,
        endpoint: this.cfg.endpoint,
      };
    } catch (err) {
      return {
        backend: 's3',
        ok: false,
        latencyMs: Date.now() - start,
        bucket: this.cfg.bucket,
        endpoint: this.cfg.endpoint,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

/**
 * Instantiates an S3 provider when enabled and configured with an endpoint
 * and bucket. Throws when S3 is enabled without endpoint or bucket unless
 * `onIncompleteS3: 'local'` is passed, and returns {@link LocalStorageProvider}
 * when S3 is disabled (or on `'local'` fallback). With `NODE_ENV=production`
 * that provider refuses every use, naming the S3 settings.
 */
export function createBlobStorage(options: CreateBlobStorageOptions = {}): BlobStorageProvider {
  const cfg = options.s3 ?? resolveS3StorageConfig(options.env);
  if (cfg.enabled) {
    const missing: string[] = [];
    if (!cfg.endpoint.trim()) missing.push('S3_ENDPOINT');
    if (!cfg.bucket.trim()) missing.push('S3_BUCKET');

    if (missing.length === 0) {
      return new S3StorageProvider(
        cfg,
        options.s3Client ? { client: options.s3Client } : undefined,
      );
    }
    if ((options.onIncompleteS3 ?? 'error') !== 'local') {
      throw new Error(
        `S3 storage is enabled (S3_ENABLED=true) but missing required settings: ${missing.join(', ')}`,
      );
    }
  }
  const localDir =
    options.localDir ??
    (options.env?.DATA_DIR ? path.join(options.env.DATA_DIR, 'data', 'blobs') : undefined);
  return new LocalStorageProvider(localDir, {
    env: options.env,
    missing: cfg.enabled
      ? [...(cfg.endpoint.trim() ? [] : ['S3_ENDPOINT']), ...(cfg.bucket.trim() ? [] : ['S3_BUCKET'])]
      : undefined,
  });
}

/** Tests connectivity for a given S3 (or disabled/local) storage config. */
export async function testS3Config(
  cfg: S3StorageConfig,
  options: S3StorageProviderOptions & { localDir?: string } = {},
): Promise<BlobStorageHealth> {
  if (!cfg.enabled) {
    return new LocalStorageProvider(options.localDir).healthCheck();
  }
  return new S3StorageProvider(cfg, options).healthCheck();
}
