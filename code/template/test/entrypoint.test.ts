import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const ENTRYPOINT = new URL('../entrypoint.sh', import.meta.url).pathname;

const PROBE = `const fs = require('node:fs');
fs.writeFileSync(
  process.env.PROBE_OUT,
  JSON.stringify({ value: process.env.INLINE_VAR ?? null, fileVar: process.env.INLINE_VAR_FILE ?? null }),
);
`;

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-entrypoint-'));
  dirs.push(dir);
  return dir;
}

function hasDash(): boolean {
  return spawnSync('dash', ['-c', 'exit 0']).status === 0;
}

function runEntrypoint(shell: string, options: { cwd?: string; env?: Record<string, string> } = {}) {
  return spawnSync(shell, [ENTRYPOINT], {
    cwd: options.cwd,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...options.env },
    encoding: 'utf8',
  });
}

function readProbe(path: string): { value: string | null; fileVar: string | null } {
  return JSON.parse(readFileSync(path, 'utf8')) as { value: string | null; fileVar: string | null };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('template/entrypoint.sh', () => {
  it('is POSIX sh syntax (sh -n and dash -n)', () => {
    expect(spawnSync('sh', ['-n', ENTRYPOINT]).status).toBe(0);
    if (hasDash()) expect(spawnSync('dash', ['-n', ENTRYPOINT]).status).toBe(0);
  });

  for (const shell of ['sh', 'dash']) {
    it(`runs under ${shell}: <NAME>_FILE wins over an inline <NAME>`, () => {
      if (shell === 'dash' && !hasDash()) return;
      const dir = tempDir();
      const secret = join(dir, 'secret');
      const probe = join(dir, 'probe.js');
      const out = join(dir, 'out.json');
      writeFileSync(secret, 'from-file\n');
      writeFileSync(probe, PROBE);

      const result = runEntrypoint(shell, {
        env: { INLINE_VAR: 'inline', INLINE_VAR_FILE: secret, PROBE_OUT: out, NEXT_SERVER: probe },
      });

      expect(result.status).toBe(0);
      const observed = readProbe(out);
      expect(observed.value).toBe('from-file');
      expect(observed.fileVar).toBeNull();
    });

    for (const lineBreak of ['\n', '\r\n']) {
      for (const trailing of ['', '\n', '\r\n', '\r\n\n\r']) {
        it(`runs under ${shell}: preserves PEM line breaks ${JSON.stringify(lineBreak)} and trims trailing ${JSON.stringify(trailing)}`, () => {
          if (shell === 'dash' && !hasDash()) return;
          const dir = tempDir();
          const secret = join(dir, 'secret');
          const probe = join(dir, 'probe.js');
          const out = join(dir, 'out.json');
          const pem = ['-----BEGIN PRIVATE KEY-----', 'dGVzdA==', '-----END PRIVATE KEY-----'].join(lineBreak); // af-verify-scrub-ignore
          writeFileSync(secret, pem + trailing);
          writeFileSync(probe, PROBE);

          const result = runEntrypoint(shell, {
            env: { INLINE_VAR_FILE: secret, PROBE_OUT: out, NEXT_SERVER: probe },
          });

          expect(result.status).toBe(0);
          expect(readProbe(out)).toEqual({ value: pem, fileVar: null });
        });
      }
    }

    it(`runs under ${shell}: inline value is kept when no *_FILE is set`, () => {
      if (shell === 'dash' && !hasDash()) return;
      const dir = tempDir();
      const probe = join(dir, 'probe.js');
      const out = join(dir, 'out.json');
      writeFileSync(probe, PROBE);

      const result = runEntrypoint(shell, {
        env: { INLINE_VAR: 'inline', PROBE_OUT: out, NEXT_SERVER: probe },
      });

      expect(result.status).toBe(0);
      expect(readProbe(out).value).toBe('inline');
    });

    it(`runs under ${shell}: preserves *_CA_FILE and SSL_CERT_FILE paths while hydrating other *_FILE secrets`, () => {
      if (shell === 'dash' && !hasDash()) return;
      const dir = tempDir();
      const dbCa = join(dir, 'db-ca.pem');
      const redisCa = join(dir, 'redis-ca.pem');
      const sslCert = join(dir, 'client-cert.pem');
      const dbUrlFile = join(dir, 'database-url');
      const envPrinter = join(dir, 'print-env.js');

      writeFileSync(dbCa, '-----BEGIN CERTIFICATE-----\ndb\n-----END CERTIFICATE-----\n');
      writeFileSync(redisCa, '-----BEGIN CERTIFICATE-----\nredis\n-----END CERTIFICATE-----\n');
      writeFileSync(sslCert, '-----BEGIN CERTIFICATE-----\nclient\n-----END CERTIFICATE-----\n');
      writeFileSync(dbUrlFile, 'postgres://user:pass@localhost:5432/app\n'); // af-verify-scrub-ignore
      writeFileSync(envPrinter, 'process.stdout.write(JSON.stringify(process.env));\n');

      const result = runEntrypoint(shell, {
        env: {
          DB_SSL_CA_FILE: dbCa,
          REDIS_CA_FILE: redisCa,
          SSL_CERT_FILE: sslCert,
          DATABASE_URL_FILE: dbUrlFile,
          NEXT_SERVER: envPrinter,
        },
      });

      expect(result.status).toBe(0);
      const env = JSON.parse(result.stdout) as Record<string, string | undefined>;
      expect(env.DB_SSL_CA_FILE).toBe(dbCa);
      expect(env.DB_SSL_CA).toBeUndefined();
      expect(env.REDIS_CA_FILE).toBe(redisCa);
      expect(env.REDIS_CA).toBeUndefined();
      expect(env.SSL_CERT_FILE).toBe(sslCert);
      expect(env.SSL_CERT).toBeUndefined();
      expect(env.DATABASE_URL).toBe('postgres://user:pass@localhost:5432/app'); // af-verify-scrub-ignore
      expect(env.DATABASE_URL_FILE).toBeUndefined();
    });
  }

  it('fails closed when a secret file is unreadable', () => {
    const dir = tempDir();
    const missing = join(dir, 'missing');
    const result = runEntrypoint('sh', {
      env: { INLINE_VAR_FILE: missing, NEXT_SERVER: join(dir, 'probe.js') },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('entrypoint: secret file for INLINE_VAR_FILE is not readable');
    expect(result.stderr).not.toContain(missing);
    expect(result.stderr).not.toContain(dir);
  });

  it('finds the workspace standalone server at template/server.js', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'template'));
    const out = join(dir, 'out.json');
    writeFileSync(join(dir, 'template', 'server.js'), PROBE);

    const result = runEntrypoint('sh', {
      cwd: dir,
      env: { INLINE_VAR: 'inline', PROBE_OUT: out },
    });

    expect(result.status).toBe(0);
    expect(readProbe(out).value).toBe('inline');
  });

  it('finds a single-package standalone server at server.js', () => {
    const dir = tempDir();
    const out = join(dir, 'out.json');
    writeFileSync(join(dir, 'server.js'), PROBE);

    const result = runEntrypoint('sh', {
      cwd: dir,
      env: { INLINE_VAR: 'inline', PROBE_OUT: out },
    });

    expect(result.status).toBe(0);
    expect(readProbe(out).value).toBe('inline');
  });

  it('instrumentation register() rejects in production outside build phase when TRUST_PROXY is invalid', async () => {
    const prevRuntime = process.env.NEXT_RUNTIME;
    const prevEnv = process.env.NODE_ENV;
    const prevPhase = process.env.NEXT_PHASE;
    const prevTrust = process.env.TRUST_PROXY;
    try {
      process.env.NEXT_RUNTIME = 'nodejs';
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      delete process.env.NEXT_PHASE;
      process.env.TRUST_PROXY = 'invalid-proxy-host';
      const { register } = await import('../src/instrumentation');
      await expect(register()).rejects.toThrow(/invalid-proxy-host/);
    } finally {
      if (prevRuntime === undefined) delete process.env.NEXT_RUNTIME;
      else process.env.NEXT_RUNTIME = prevRuntime;
      if (prevEnv === undefined) delete (process.env as Record<string, string | undefined>).NODE_ENV;
      else (process.env as Record<string, string | undefined>).NODE_ENV = prevEnv;
      if (prevPhase === undefined) delete process.env.NEXT_PHASE;
      else process.env.NEXT_PHASE = prevPhase;
      if (prevTrust === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = prevTrust;
    }
  });
});