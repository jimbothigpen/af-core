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
      '.github/dependabot.yml': `env:\n  ${FLAG}: "true"\n`,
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

  it.each<[string, string]>([
    ['.env', `PORT=1\n${FLAG}=true\n`],
    ['.env.production', `PORT=1\n${FLAG}_FILE=/run/secrets/x\n`],
    ['docker/entrypoint.sh', `#!/bin/sh\nexport ${FLAG}=true\n`],
    ['.github/workflows/deploy.yml', `env:\n  ${FLAG}: 'true'\n`],
    ['compose.yaml', `environment:\n  - ${FLAG}=true\n`],
    ['k8s/deploy.yaml', `env:\n  - name: ${FLAG}\n    value: "true"\n`],
    ['k8s/deploy.json', `{"env": [\n  {"name": "${FLAG}", "value": "true"}\n]}\n`],
    ['deploy/env.json', `{\n  "${FLAG}": "true"\n}\n`],
    ['render.yaml', `envVars:\n  - key: ${FLAG}\n    value: true\n`],
    ['Dockerfile', `FROM x\nENV ${FLAG} true\n`],
    ['package.json', `{"scripts": {\n  "start": "${FLAG}=true node server.js"}}\n`],
    ['deploy/app.toml', `[env]\n${FLAG} = "true"\n`],
  ])('finds the switch set in %s', (file, content) => {
    expect(found({ [file]: content })).toEqual([`${file}:2`]);
  });

  it.each<[string, string]>([
    ['settings.json', `{\n  "description": "${FLAG} is for tests only"\n}\n`],
    ['openapi.json', `{"description": "Never set ${FLAG}=true in a deployment"}\n`],
    ['docs.yaml', `description: Never set ${FLAG}=true in a deployment\n`],
    ['docs.yml', `description: >\n  Never set\n  ${FLAG}=true here\n`],
    ['names.json', `{"names": [\n  "${FLAG}",\n  "${FLAG}_FILE"\n]}\n`],
    ['names.yaml', `names:\n  - ${FLAG}\n  - ${FLAG}_FILE\n`],
    ['compose.yaml', `# - ${FLAG}=true\nenvironment:\n  - PORT=1 # not ${FLAG}=true\n`],
    ['.env', `# ${FLAG}=true\n`],
    ['start.sh', `# export ${FLAG}=true\nif [ "\${${FLAG}:-}" = true ]; then exit 1; fi\nunset ${FLAG}\n`],
  ])('passes %s, which does not set the switch', (file, content) => {
    expect(found({ [file]: content })).toEqual([]);
  });

  it.each<[string, string]>([
  ['start.sh', `#!/bin/sh\ndocker run --env=${FLAG} my-image\n`],
  ['compose.yaml', `services:\n  app:\n    environment: [${FLAG}]\n`],
  ['compose.yaml', `services:\n  app:\n    environment: &shared\n      - ${FLAG}\n`],
])('flags additional pass-through forms in %s: %s', (file, content) => {
  expect(found({ [file]: content })).toHaveLength(1);
});

it('does not flag a grep guard that only searches for the switch', () => {
  expect(found({ 'guard.sh': `#!/bin/sh\n! grep -r -e ${FLAG} deploy/\n` })).toEqual([]);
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
      '.github/workflows/ci.yml': `jobs:\n  test:\n    env:\n      ${FLAG}: "true"\n`,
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
    expect(out).toContain('.github/workflows/ci.yml:4');
  });

  it.each<[string, string]>([
    ['compose.yaml', `services:\n  app:\n    environment:\n      - ${FLAG}\n`],
    ['compose.yaml', `services:\n  app:\n    environment:\n      - ${FLAG}_FILE\n`],
    ['start.sh', `#!/bin/sh\ndocker run -e ${FLAG} my-image\n`],
    ['.github/workflows/ci.yml', `jobs:\n  e2e:\n    steps:\n      - run: docker run --env ${FLAG} my-image\n`],
  ])('flags pass-through of the test switch in %s', (file, content) => {
    expect(found({ [file]: content }).length).toBeGreaterThan(0);
  });
});

it.each([
  ['split.sh', `#!/bin/sh\ndocker run --rm \\\n  -e ${FLAG} img\n`],
  ['.github/workflows/split.yml', `jobs:\n  a:\n    steps:\n      - run: |\n          docker run --rm \\\n            -e ${FLAG} img\n`],
  ['compose.sh', `docker compose -f a.yml run -e ${FLAG} app\n`],
  ['compose-v1.sh', `docker-compose run -e ${FLAG} app\n`],
  ['exec.sh', `docker exec -e ${FLAG} c sh\n`],
  ['quoted.sh', `docker run -e "U=a?x=1&y=2" -e ${FLAG} img\n`],
])('flags the pass-through in %s', (file, content) => {
  expect(found({ [file]: content })).toHaveLength(1);
});

it('does not join a docker command with a later one', () => {
  expect(found({ 'two.sh': `docker run img; grep -e ${FLAG} deploy/\n` })).toEqual([]);
});
