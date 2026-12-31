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
const FLAG = 'AF_TEST_ALLOW_LOCAL_STATE';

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
      Dockerfile: `FROM x\n# VOLUME /data\n# ${FLAG}=true\nRUN echo VOLUME\n`,
      'test/fixtures/Dockerfile': 'FROM x\nVOLUME /data\n',
      'compose.yaml': `services:\n  db:\n    volumes:\n      - pg:/var/lib/postgresql/data\n# ${FLAG}\nvolumes:\n  pg:\n`,
      '.github/workflows/ci.yml': `env:\n  ${FLAG}: "true"\n`,
    })).toEqual([]);
  });

  it.each<[string, string]>([
    ['Dockerfile', `FROM x\nENV ${FLAG}=true\n`],
    ['compose.yaml', `services:\n  ${FLAG}: "true"\n`],
    ['docker-compose.prod.yml', `environment:\n  - ${FLAG}=1\n`],
    ['deploy/stack.yaml', `env:\n  - name: ${FLAG}\n`],
    ['deploy/service.json', `{\n "env": {"${FLAG}": "true"}}\n`],
    ['.env.example', `PORT=1\n${FLAG}=true\n`],
  ])('fails when %s sets the test switch', (file, content) => {
    expect(found({ [file]: content })).toEqual([`${file}:2`]);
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
});
