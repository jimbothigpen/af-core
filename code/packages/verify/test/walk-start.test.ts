import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runWalkApi } from '../src/walk-api.js';
import { runWalkSteps, startLocal, walkCheck } from '../src/walk.js';

const run = { cwd: '.', timeoutMs: 30_000, verbose: false };
const made: string[] = [];
afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** Notes each start in starts.log, then answers 200 to the health probes. */
const OWN_SERVER = `
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
const { PORT, HOSTNAME, PUBLIC_URL, NODE_ENV, AF_TEST_ALLOW_LOCAL_STATE: flag } = process.env;
appendFileSync('starts.log', JSON.stringify({ pid: process.pid, PORT, HOSTNAME, PUBLIC_URL, NODE_ENV, flag }) + '\\n');
createServer((req, res) => {
  res.statusCode = req.url === '/api/health' || req.url === '/api/ready' ? 200 : 404;
  res.end('{}');
}).listen(Number(PORT), HOSTNAME);
`;

/** Prints 14 lines and ends. */
const BROKEN_SERVER = `
for (let i = 1; i <= 14; i++) console.error('line-' + i + ';');
process.exitCode = 1;
`;

function service(server: string, config: unknown = { walk: { start: ['node', 'src/server.ts'] } }): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-walk-start-'));
  made.push(dir);
  mkdirSync(join(dir, '.next'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'src/server.ts'), server);
  writeFileSync(join(dir, 'af-verify.json'), typeof config === 'string' ? config : JSON.stringify(config));
  return dir;
}

const starts = (dir: string) =>
  readFileSync(join(dir, 'starts.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

const playwright = {
  chromium: {
    launch: async (): Promise<never> => {
      throw new Error('browser reached');
    },
  },
};

const forms = {
  browser: (dir: string) => walkCheck({ dir, localBuild: true, playwright })(run),
  api: (dir: string) => walkCheck({ dir, localBuild: true, api: true, walkApi: runWalkApi })(run),
};

function expectLastTenLines(text: string) {
  expect(text).toContain('did not get ready:');
  for (let i = 5; i <= 14; i++) expect(text).toContain(`line-${i};`);
  expect(text).not.toContain('line-4;');
}

describe('walk with its own start program', () => {
  it('starts it for the browser walk and restarts it with the same command', async () => {
    const dir = service(OWN_SERVER);
    const local = await startLocal(dir);
    try {
      await local.restart();
    } finally {
      await local.stop();
    }
    const [first, second] = starts(dir);
    expect(second.pid).not.toBe(first.pid);
    for (const start of [first, second]) {
      expect(start).toMatchObject({ HOSTNAME: '127.0.0.1', PUBLIC_URL: local.base, NODE_ENV: 'production' });
      expect(start.flag).toBeUndefined();
      expect(local.base).toBe(`http://127.0.0.1:${start.PORT}`);
    }
  }, 30_000);

  it('starts it for the API walk', async () => {
    const dir = service(OWN_SERVER);
    const result = await runWalkApi({ dir });
    expect(result.steps.length).toBeGreaterThan(0);
    expect(starts(dir)).toEqual([expect.objectContaining({ HOSTNAME: '127.0.0.1', PORT: expect.any(String), NODE_ENV: 'production' })]);
  }, 60_000);

  it.each(Object.entries(forms))('%s: a service that does not get ready shows its last 10 lines', async (_, walk) => {
    const result = await walk(service(BROKEN_SERVER));
    expect(result.ok).toBe(false);
    expectLastTenLines(result.detail!);
  }, 30_000);

  it('shows the lines when a restart does not get ready', async () => {
    const once = `import { existsSync } from 'node:fs';
if (existsSync('starts.log')) { ${BROKEN_SERVER} } else { ${OWN_SERVER.replace(/^import .*$/gm, '')} }`;
    const dir = service(`import { appendFileSync } from 'node:fs';\nimport { createServer } from 'node:http';\n${once}`);
    const local = await startLocal(dir);
    try {
      const [step] = await runWalkSteps(
        [{ id: '5', title: 'restart', writes: true, run: () => local.restart() }],
        {},
        { write: true },
      );
      expectLastTenLines(step!.detail!);
    } finally {
      await local.stop();
    }
  }, 30_000);
});

describe('walk.start in af-verify.json', () => {
  const wrong: Array<[string, unknown]> = [
    ['not a list', 'node src/server.ts'],
    ['another program', ['npm', 'src/server.ts']],
    ['one entry', ['node']],
    ['three entries', ['node', 'src/server.ts', '--x']],
    ['not a string', ['node', 1]],
    ['a missing file', ['node', 'src/none.ts']],
    ['a directory', ['node', 'src']],
    ['a file outside', ['node', '../outside.ts']],
    ['a link to outside', ['node', 'src/link.ts']],
  ];

  it.each(wrong)('refuses %s', async (_, start) => {
    const dir = service(OWN_SERVER, { walk: { start } });
    const outside = service(OWN_SERVER);
    writeFileSync(join(dir, '..', 'outside.ts'), '');
    made.push(join(dir, '..', 'outside.ts'));
    symlinkSync(join(outside, 'src/server.ts'), join(dir, 'src/link.ts'));
    for (const walk of Object.values(forms)) {
      const result = await walk(dir);
      expect(result.ok).toBe(false);
      expect(result.detail).toContain('af-verify.json: walk.start');
    }
  });

  it('refuses a file that is not JSON', async () => {
    const result = await forms.browser(service(OWN_SERVER, '{'));
    expect(result.detail).toContain('invalid af-verify.json');
  });
});
