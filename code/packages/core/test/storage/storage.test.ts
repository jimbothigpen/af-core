import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createBlobStorage,
  LocalStorageProvider,
  resolveS3StorageConfig,
  S3StorageProvider,
  testS3Config,
  type S3ClientLike,
  type S3StorageConfig,
} from '../../src/storage/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'af-storage-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('LocalStorageProvider', () => {
  it('supports putObject, getObject, deleteObject, and healthCheck', async () => {
    const dir = makeTempDir();
    const provider = new LocalStorageProvider(dir);

    const health = await provider.healthCheck();
    expect(health.backend).toBe('local');
    expect(health.ok).toBe(true);
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);

    const payload = Buffer.from('hello blob storage', 'utf8');
    const storedKey = await provider.putObject('nested/doc.txt', payload);
    expect(storedKey).toBe('nested/doc.txt');

    const loaded = await provider.getObject('nested/doc.txt');
    expect(loaded).toEqual(payload);

    await provider.deleteObject('nested/doc.txt');
    expect(await provider.getObject('nested/doc.txt')).toBeNull();

    // Deleting missing keys is a no-op
    await expect(provider.deleteObject('nested/missing.txt')).resolves.toBeUndefined();
  });

  it('stores and reads back a 250-character file name', async () => {
    const dir = makeTempDir();
    const provider = new LocalStorageProvider(dir);
    const key = 'a'.repeat(250);
    const payload = Buffer.from('long file name', 'utf8');

    expect(await provider.putObject(key, payload)).toBe(key);
    expect(await provider.getObject(key)).toEqual(payload);
    expect(fs.readdirSync(dir)).toEqual([key]);
  });

  it('rejects path traversal, absolute paths, empty keys, and NUL bytes', async () => {
    const dir = makeTempDir();
    const provider = new LocalStorageProvider(dir);

    const badKeys = [
      '',
      '.',
      '..',
      '../escape.txt',
      'a/../../escape.txt',
      '..\\escape.txt',
      '/etc/passwd',
      'foo\0bar',
    ];

    for (const bad of badKeys) {
      expect(() => provider.resolvePath(bad)).toThrow();
      await expect(provider.putObject(bad, Buffer.from('x'))).rejects.toThrow();
      await expect(provider.getObject(bad)).rejects.toThrow();
      await expect(provider.deleteObject(bad)).rejects.toThrow();
    }

    // Sibling prefix trick must also fail
    expect(() => provider.resolvePath(`../${path.basename(dir)}-sibling/x.txt`)).toThrow();
  });

  it('overwrites existing file atomically on the normal path without leaving temp files', async () => {
    const dir = makeTempDir();
    const provider = new LocalStorageProvider(dir);

    await provider.putObject('nested/doc.txt', Buffer.from('original content', 'utf8'));
    await provider.putObject('nested/doc.txt', Buffer.from('updated content', 'utf8'));

    expect(await provider.getObject('nested/doc.txt')).toEqual(
      Buffer.from('updated content', 'utf8'),
    );
    expect(fs.readdirSync(path.join(dir, 'nested'))).toEqual(['doc.txt']);
  });

  it('leaves old content and removes temp file when write fails during overwrite', async () => {
    const dir = makeTempDir();
    const provider = new LocalStorageProvider(dir);
    const original = Buffer.from('original complete content', 'utf8');
    await provider.putObject('nested/doc.txt', original);

    const targetDir = path.join(dir, 'nested');
    const targetPath = path.join(targetDir, 'doc.txt');
    const realWriteFileSync = fs.writeFileSync.bind(fs);

    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((filePath, ...rest) => {
      expect(filePath).not.toBe(targetPath);
      expect(path.dirname(String(filePath))).toBe(targetDir);
      // Simulate partial write before failure
      realWriteFileSync(filePath, Buffer.from('partial', 'utf8'));
      throw new Error('ENOSPC: no space left on device');
    });

    await expect(
      provider.putObject('nested/doc.txt', Buffer.from('new content', 'utf8')),
    ).rejects.toThrow('ENOSPC');

    expect(await provider.getObject('nested/doc.txt')).toEqual(original);
    expect(fs.readdirSync(targetDir)).toEqual(['doc.txt']);
  });

  it('leaves old content and removes temp file when rename fails during overwrite', async () => {
    const dir = makeTempDir();
    const provider = new LocalStorageProvider(dir);
    const original = Buffer.from('original complete content', 'utf8');
    await provider.putObject('nested/doc.txt', original);

    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    await expect(
      provider.putObject('nested/doc.txt', Buffer.from('new content', 'utf8')),
    ).rejects.toThrow('EACCES');

    expect(await provider.getObject('nested/doc.txt')).toEqual(original);
    expect(fs.readdirSync(path.join(dir, 'nested'))).toEqual(['doc.txt']);
  });

  it('returns null on ENOENT for getObject and ignores ENOENT for deleteObject, but throws on EACCES and ENOTDIR', async () => {
    const dir = makeTempDir();
    const provider = new LocalStorageProvider(dir);

    // ENOENT: missing file returns null / delete is a no-op
    expect(await provider.getObject('missing/file.txt')).toBeNull();
    await expect(provider.deleteObject('missing/file.txt')).resolves.toBeUndefined();

    // ENOTDIR: parent path segment is a regular file, not a directory
    await provider.putObject('not-a-dir', Buffer.from('file', 'utf8'));
    await expect(provider.getObject('not-a-dir/child.txt')).rejects.toMatchObject({
      code: 'ENOTDIR',
    });
    await expect(provider.deleteObject('not-a-dir/child.txt')).rejects.toMatchObject({
      code: 'ENOTDIR',
    });

    // EACCES: unreadable folder
    const lockedDir = path.join(dir, 'locked');
    await provider.putObject('locked/secret.txt', Buffer.from('secret', 'utf8'));
    fs.chmodSync(lockedDir, 0o000);
    try {
      await expect(provider.getObject('locked/secret.txt')).rejects.toMatchObject({
        code: 'EACCES',
      });
      await expect(provider.deleteObject('locked/secret.txt')).rejects.toMatchObject({
        code: 'EACCES',
      });
    } finally {
      fs.chmodSync(lockedDir, 0o755);
    }
  });
});

describe('S3StorageProvider', () => {
  const baseCfg: S3StorageConfig = {
    enabled: true,
    endpoint: 'https://s3.example.test',
    bucket: 'test-bucket',
    region: 'us-east-1',
    forcePathStyle: true,
    accessKey: 'key-id',
    secretKey: 'secret-val',
  };

  it('delegates put/get/delete/healthCheck to the S3 client', async () => {
    const sent: unknown[] = [];
    const store = new Map<string, Buffer>();

    const mockClient: S3ClientLike = {
      send: vi.fn(async (command: unknown) => {
        sent.push(command);
        if (command instanceof PutObjectCommand) {
          store.set(command.input.Key!, command.input.Body as Buffer);
          return {};
        }
        if (command instanceof GetObjectCommand) {
          const val = store.get(command.input.Key!);
          if (!val) {
            const err = new Error('Not found') as Error & { name: string };
            err.name = 'NoSuchKey';
            throw err;
          }
          return {
            Body: {
              transformToByteArray: async () => new Uint8Array(val),
            },
          };
        }
        if (command instanceof DeleteObjectCommand) {
          store.delete(command.input.Key!);
          return {};
        }
        if (command instanceof HeadBucketCommand) {
          return {};
        }
        throw new Error('Unexpected command');
      }),
    };

    const provider = new S3StorageProvider(baseCfg, { client: mockClient });
    expect(provider.backend).toBe('s3');

    expect(await provider.putObject('items/a.bin', Buffer.from('abc'), 'application/octet-stream')).toBe(
      'items/a.bin',
    );
    expect(await provider.getObject('items/a.bin')).toEqual(Buffer.from('abc'));
    expect(await provider.getObject('items/missing.bin')).toBeNull();

    await provider.deleteObject('items/a.bin');
    expect(await provider.getObject('items/a.bin')).toBeNull();

    const health = await provider.healthCheck();
    expect(health).toMatchObject({
      backend: 's3',
      ok: true,
      bucket: 'test-bucket',
      endpoint: 'https://s3.example.test',
    });
    expect(sent.length).toBeGreaterThanOrEqual(5);
  });

  it('returns null on NoSuchKey and rethrows NoSuchBucket, bare 404, and unexpected errors', async () => {
    const mockClient: S3ClientLike = {
      send: vi.fn(async (command: unknown) => {
        if (command instanceof GetObjectCommand) {
          if (command.input.Key === 'not-found') {
            const err = new Error('NoSuchKey') as Error & {
              name: string;
              $metadata?: { httpStatusCode?: number };
            };
            err.name = 'NoSuchKey';
            err.$metadata = { httpStatusCode: 404 };
            throw err;
          }
          if (command.input.Key === 'wrong-bucket') {
            const err = new Error('The specified bucket does not exist') as Error & {
              name: string;
              $metadata?: { httpStatusCode?: number };
            };
            err.name = 'NoSuchBucket';
            err.$metadata = { httpStatusCode: 404 };
            throw err;
          }
          if (command.input.Key === 'bare-404') {
            throw { $metadata: { httpStatusCode: 404 } };
          }
        }
        throw new Error('S3 network failure');
      }),
    };

    const provider = new S3StorageProvider(baseCfg, { client: mockClient });
    expect(await provider.getObject('not-found')).toBeNull();
    await expect(provider.getObject('wrong-bucket')).rejects.toMatchObject({
      name: 'NoSuchBucket',
    });
    await expect(provider.getObject('bare-404')).rejects.toMatchObject({
      $metadata: { httpStatusCode: 404 },
    });
    await expect(provider.getObject('boom')).rejects.toThrow('S3 network failure');

    const health = await provider.healthCheck();
    expect(health).toMatchObject({
      backend: 's3',
      ok: false,
      bucket: 'test-bucket',
      endpoint: 'https://s3.example.test',
      error: 'S3 network failure',
    });
  });
});

describe('LocalStorageProvider streaming', () => {
  it('round-trips a multi-chunk stream and creates parent folders', async () => {
    const provider = new LocalStorageProvider(makeTempDir());
    const chunks = [Buffer.alloc(1 << 20, 'a'), Buffer.alloc(1 << 20, 'b'), Buffer.from('end')];

    expect(await provider.putObjectStream('models/v1/weights.bin', Readable.from(chunks))).toBe(
      'models/v1/weights.bin',
    );

    const stream = await provider.getObjectStream('models/v1/weights.bin');
    expect(stream).toBeInstanceOf(Readable);
    expect((await buffer(stream!)).equals(Buffer.concat(chunks))).toBe(true);
  });

  it('keeps the old object visible until the new stream is complete', async () => {
    const dir = makeTempDir();
    const provider = new LocalStorageProvider(dir);
    await provider.putObject('doc.txt', Buffer.from('old'));

    const source = new PassThrough();
    const pending = provider.putObjectStream('doc.txt', source);
    source.write('new ');
    await vi.waitFor(() => expect(fs.readdirSync(dir)).toHaveLength(2));
    expect(await provider.getObject('doc.txt')).toEqual(Buffer.from('old'));

    source.end('content');
    await pending;
    expect(await provider.getObject('doc.txt')).toEqual(Buffer.from('new content'));
    expect(fs.readdirSync(dir)).toEqual(['doc.txt']);
  });

  it('keeps the old object and removes the temp file when the source stream fails', async () => {
    const dir = makeTempDir();
    const provider = new LocalStorageProvider(dir);
    await provider.putObject('doc.txt', Buffer.from('old'));

    const source = Readable.from(
      (async function* () {
        yield Buffer.from('partial');
        throw new Error('source failed');
      })(),
    );
    await expect(provider.putObjectStream('doc.txt', source)).rejects.toThrow('source failed');

    expect(await provider.getObject('doc.txt')).toEqual(Buffer.from('old'));
    expect(fs.readdirSync(dir)).toEqual(['doc.txt']);
  });

  it('removes the temp file when rename fails', async () => {
    const dir = makeTempDir();
    const provider = new LocalStorageProvider(dir);
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    await expect(provider.putObjectStream('doc.txt', Readable.from(['x']))).rejects.toThrow('EACCES');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('returns null for a missing key and rejects directories and non-directory parents', async () => {
    const provider = new LocalStorageProvider(makeTempDir());
    expect(await provider.getObjectStream('missing/file.bin')).toBeNull();

    await provider.putObject('dir/file', Buffer.from('x'));
    await expect(provider.getObjectStream('dir')).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(provider.getObjectStream('dir/file/child')).rejects.toMatchObject({
      code: 'ENOTDIR',
    });
  });

  it('rejects traversal keys and destroys the source stream', async () => {
    const provider = new LocalStorageProvider(makeTempDir());
    for (const bad of ['', '..', '../escape', 'a/../../escape', '..\\escape', '/etc/passwd', 'a\0b']) {
      const source = Readable.from(['x']);
      await expect(provider.putObjectStream(bad, source)).rejects.toThrow(/storage key/i);
      expect(source.destroyed).toBe(true);
      await expect(provider.getObjectStream(bad)).rejects.toThrow(/storage key/i);
    }
  });
});

describe('S3StorageProvider streaming', () => {
  const cfg: S3StorageConfig = {
    enabled: true,
    endpoint: 'https://s3.example.test',
    bucket: 'test-bucket',
    region: 'us-east-1',
    forcePathStyle: true,
    accessKey: 'key-id',
    secretKey: 'secret-val',
  };

  it('passes the stream through as the request body with type and length', async () => {
    const send = vi.fn(async (_command: unknown) => ({}));
    const provider = new S3StorageProvider(cfg, { client: { send } });
    const source = new PassThrough();

    expect(
      await provider.putObjectStream('m/a.bin', source, 'model/x', { contentLength: 3 }),
    ).toBe('m/a.bin');

    const command = send.mock.calls[0]![0] as PutObjectCommand;
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command.input.Body).toBe(source);
    expect(command.input).toMatchObject({
      Bucket: 'test-bucket',
      Key: 'm/a.bin',
      ContentType: 'model/x',
      ContentLength: 3,
    });
  });

  it('rejects a stream of unknown length before sending and destroys it', async () => {
    const send = vi.fn(async () => ({}));
    const provider = new S3StorageProvider(cfg, { client: { send } });
    const source = new PassThrough();

    await expect(provider.putObjectStream('a', source)).rejects.toThrow(/contentLength/);
    expect(send).not.toHaveBeenCalled();
    expect(source.destroyed).toBe(true);
  });

  it('destroys the source stream when the upload fails', async () => {
    const provider = new S3StorageProvider(cfg, {
      client: {
        send: async () => {
          throw new Error('S3 network failure');
        },
      },
    });
    const source = new PassThrough();

    await expect(
      provider.putObjectStream('a', source, undefined, { contentLength: 1 }),
    ).rejects.toThrow('S3 network failure');
    expect(source.destroyed).toBe(true);
  });

  it('returns the response body stream, null on NoSuchKey or no body, and rethrows the rest', async () => {
    const body = Readable.from(['abc']);
    const provider = new S3StorageProvider(cfg, {
      client: {
        send: async (command: unknown) => {
          const key = (command as GetObjectCommand).input.Key;
          if (key === 'found') return { Body: body };
          if (key === 'empty') return {};
          const err = new Error('failed');
          err.name = key === 'missing' ? 'NoSuchKey' : 'NoSuchBucket';
          throw err;
        },
      },
    });

    expect(await provider.getObjectStream('found')).toBe(body);
    expect(await provider.getObjectStream('missing')).toBeNull();
    expect(await provider.getObjectStream('empty')).toBeNull();
    await expect(provider.getObjectStream('other')).rejects.toMatchObject({ name: 'NoSuchBucket' });
  });

  it('uploads and downloads streams with the real S3 client over HTTP', async () => {
    const uploads: string[] = [];
    const server = http.createServer(async (req, res) => {
      const received = await buffer(req);
      if (req.method === 'PUT') uploads.push(received.toString('latin1'));
      res.end(req.method === 'GET' ? 'downloaded' : '');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as { port: number };
      const provider = new S3StorageProvider({ ...cfg, endpoint: `http://127.0.0.1:${port}` });
      const file = path.join(makeTempDir(), 'model.bin');
      fs.writeFileSync(file, 'from-a-file');

      await provider.putObjectStream('file', fs.createReadStream(file));
      await provider.putObjectStream('memory', Readable.from([Buffer.from('from-memory')]), undefined, {
        contentLength: 11,
      });
      expect(uploads).toHaveLength(2);
      expect(uploads[0]).toContain('from-a-file');
      expect(uploads[1]).toContain('from-memory');

      const stream = await provider.getObjectStream('file');
      expect((await buffer(stream!)).toString()).toBe('downloaded');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('resolveS3StorageConfig and createBlobStorage', () => {
  it('resolves S3 config from env and AWS-style fallback env vars', () => {
    const empty = resolveS3StorageConfig({});
    expect(empty).toEqual({
      enabled: false,
      endpoint: '',
      bucket: '',
      region: 'us-east-1',
      forcePathStyle: true,
      accessKey: '',
      secretKey: '',
    });

    const configured = resolveS3StorageConfig({
      S3_ENABLED: 'true',
      S3_ENDPOINT: 'https://storage.example.test',
      S3_BUCKET: 'my-bucket',
      S3_REGION: 'eu-west-1',
      S3_FORCE_PATH_STYLE: 'false',
      S3_ACCESS_KEY_ID: 'ak-id',
      S3_SECRET_ACCESS_KEY: 'sk-val',
    });
    expect(configured).toEqual({
      enabled: true,
      endpoint: 'https://storage.example.test',
      bucket: 'my-bucket',
      region: 'eu-west-1',
      forcePathStyle: false,
      accessKey: 'ak-id',
      secretKey: 'sk-val',
    });
  });

  it('returns LocalStorageProvider when S3 is disabled', () => {
    const dir = makeTempDir();

    const disabledWithConfig = createBlobStorage({
      env: { S3_ENABLED: 'false', S3_ENDPOINT: 'https://s3.example.test', S3_BUCKET: 'b' },
      localDir: dir,
    });
    expect(disabledWithConfig.backend).toBe('local');

    const disabledEmpty = createBlobStorage({
      env: {},
      localDir: dir,
    });
    expect(disabledEmpty.backend).toBe('local');
  });

  it('stores blobs on local disk when no S3 setting is given', async () => {
    for (const s3 of [{}, { S3_ENABLED: '', S3_ENDPOINT: '', S3_BUCKET: '', S3_REGION: '' }]) {
      const dir = makeTempDir();
      const provider = createBlobStorage({ env: { DATA_DIR: dir, ...s3 } });
      expect(provider.backend).toBe('local');

      const payload = Buffer.from('stored locally', 'utf8');
      await provider.putObject('nested/doc.txt', payload);
      expect(await provider.getObject('nested/doc.txt')).toEqual(payload);
      expect(fs.readFileSync(path.join(dir, 'data', 'blobs', 'nested', 'doc.txt'))).toEqual(payload);
    }
  });

  it('throws and names missing settings when S3 is enabled without endpoint or bucket', () => {
    const dir = makeTempDir();

    expect(() =>
      createBlobStorage({
        env: { S3_ENABLED: 'true', S3_BUCKET: 'my-bucket' },
        localDir: dir,
      }),
    ).toThrow(/S3_ENDPOINT/);

    expect(() =>
      createBlobStorage({
        env: { S3_ENABLED: 'true', S3_ENDPOINT: 'https://s3.example.test' },
        localDir: dir,
      }),
    ).toThrow(/S3_BUCKET/);

    expect(() =>
      createBlobStorage({
        env: { S3_ENABLED: 'true' },
        localDir: dir,
      }),
    ).toThrow(/S3_ENDPOINT.*S3_BUCKET|S3_BUCKET.*S3_ENDPOINT/);

    expect(() =>
      createBlobStorage({
        env: { S3_ENABLED: 'true' },
        localDir: dir,
        onIncompleteS3: 'error',
      }),
    ).toThrow(/S3_ENDPOINT/);
  });

  it('falls back to LocalStorageProvider when onIncompleteS3 is local', () => {
    const dir = makeTempDir();

    const missingEndpoint = createBlobStorage({
      env: { S3_ENABLED: 'true', S3_BUCKET: 'my-bucket' },
      localDir: dir,
      onIncompleteS3: 'local',
    });
    expect(missingEndpoint.backend).toBe('local');

    const missingBucket = createBlobStorage({
      env: { S3_ENABLED: 'true', S3_ENDPOINT: 'https://s3.example.test' },
      localDir: dir,
      onIncompleteS3: 'local',
    });
    expect(missingBucket.backend).toBe('local');
  });

  it('returns S3StorageProvider when S3 is enabled with endpoint and bucket', async () => {
    const s3 = createBlobStorage({
      env: {
        S3_ENABLED: 'true',
        S3_ENDPOINT: 'https://s3.example.test',
        S3_BUCKET: 'my-bucket',
      },
      s3Client: { send: vi.fn(async () => ({})) },
    });
    expect(s3.backend).toBe('s3');
    expect((await s3.healthCheck()).ok).toBe(true);
  });

  it('tests S3 config or falls back to local health check when disabled', async () => {
    const dir = makeTempDir();
    const localHealth = await testS3Config(
      {
        enabled: false,
        endpoint: '',
        bucket: '',
        region: 'us-east-1',
        forcePathStyle: true,
        accessKey: '',
        secretKey: '',
      },
      { localDir: dir },
    );
    expect(localHealth.backend).toBe('local');
    expect(localHealth.ok).toBe(true);

    const s3Health = await testS3Config(
      {
        enabled: true,
        endpoint: 'https://s3.example.test',
        bucket: 'test-bucket',
        region: 'us-east-1',
        forcePathStyle: true,
        accessKey: '',
        secretKey: '',
      },
      { client: { send: vi.fn(async () => ({})) } },
    );
    expect(s3Health.backend).toBe('s3');
    expect(s3Health.ok).toBe(true);
  });
});
