import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { checkLocalState } from '../src/localState.js';

const template = fileURLToPath(new URL('../../../template', import.meta.url));
const made: string[] = [];
afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function service(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-verify-local-'));
  made.push(dir);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return dir;
}
const found = (files: Record<string, string>) => checkLocalState(service(files)).findings.map((f) => `${f.file}:${f.line}`);

describe('local-state', () => {
  it('passes the template', () => {
    expect(checkLocalState(template).findings).toEqual([]);
  });

  it.each(['VOLUME /data', 'volume ["/data"]', 'ONBUILD VOLUME /data', 'VOLUME \\\n  /data'])('fails on %j in a Dockerfile', (line) => {
    expect(found({ Dockerfile: `FROM x\n${line}\n` })).toEqual(['Dockerfile:2']);
  });

  it('reads every Dockerfile of the service', () => {
    expect(found({ 'docker/agent/Dockerfile': 'FROM x\nVOLUME /a\n', 'Dockerfile.worker': 'FROM x\nVOLUME /b\n' }))
      .toEqual(['Dockerfile.worker:2', 'docker/agent/Dockerfile:2']);
  });

  it('passes comments, other words, compose volumes and tests', () => {
    expect(found({
      Dockerfile: 'FROM x\n# VOLUME /data\nRUN echo VOLUME\n',
      'test/fixtures/Dockerfile': 'FROM x\nVOLUME /data\n',
      'compose.yaml': 'services:\n  db:\n    volumes:\n      - pg:/var/lib/postgresql/data\nvolumes:\n  pg:\n',
    })).toEqual([]);
  });

  it('runs by default', async () => {
    const dir = service({ 'package.json': '{"name":"x","version":"1.0.0"}', Dockerfile: 'FROM x\nVOLUME /data\n' });
    let out = '';
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    let code: number;
    try {
      code = await main([dir, '--verbose']);
    } finally {
      process.stdout.write = write;
    }
    expect(code).toBe(1);
    expect(out).toContain('Dockerfile:2');
  });

  it('also reads the repository root when --repo-root is passed', async () => {
    const root = service({
      Dockerfile: 'FROM x\nVOLUME /data\n',
      'web/package.json': '{"name":"x","version":"1.0.0"}',
    });
    const web = join(root, 'web');
    let out = '';
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    let code: number;
    try {
      code = await main(['--only', 'local-state', '--repo-root', root, web]);
    } finally {
      process.stdout.write = write;
    }
    expect(code).toBe(1);
    expect(out).toContain('Dockerfile:2');
  });

  it('passes a test switch that is no longer needed', () => {
    expect(found({
      '.env': 'AF_TEST_ALLOW_LOCAL_STATE=true\n',
      'compose.yaml': 'services:\n  app:\n    environment:\n      - AF_TEST_ALLOW_LOCAL_STATE=true\n',
      'start.sh': '#!/bin/sh\nAF_TEST_ALLOW_LOCAL_STATE=true node server.js\n',
      '.github/workflows/ci.yml': "jobs:\n  e2e:\n    env:\n      AF_TEST_ALLOW_LOCAL_STATE: 'true'\n",
      Dockerfile: 'FROM x\nENV AF_TEST_ALLOW_LOCAL_STATE=true\n',
    })).toEqual([]);
  });
});
