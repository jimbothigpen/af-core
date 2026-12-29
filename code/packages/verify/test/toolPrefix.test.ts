import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { toolPrefixCheck } from '../src/toolPrefix.js';

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function service(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-verify-prefix-'));
  roots.push(dir);
  for (const [rel, body] of Object.entries({ 'package.json': '{"name":"x","version":"1.0.0"}', ...files })) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

const run = async (files: Record<string, string>) =>
  toolPrefixCheck(service(files))({ cwd: '.', timeoutMs: 1000, verbose: false });

const route = (options: string) => `const handler = createMcpHandler({ name: 'x', ${options} tools: [] });\n`;

describe('tool-prefix check', () => {
  it('passes without a note when toolPrefix is declared', async () => {
    for (const options of ["toolPrefix: 'x',", 'toolPrefix,']) {
      const result = await run({ 'src/app/api/mcp/route.ts': route(options) });
      expect(result).toMatchObject({ name: 'tool-prefix', ok: true });
      expect(result.detail).toBeUndefined();
    }
  });

  it('notes, without failing, a handler with no toolPrefix', async () => {
    const result = await run({
      'src/app/api/mcp/route.ts': `// toolPrefix: 'x'\n${route("version: 'toolPrefix',")}`,
    });
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('note');
    expect(result.output).toContain('src/app/api/mcp/route.ts:2');
  });

  it('ignores tests, build output and services without an MCP handler', async () => {
    const result = await run({
      'src/index.ts': '// createMcpHandler({})\nexport const a = 1;\n',
      'test/a.test.ts': route(''),
      'dist/a.js': route(''),
      'node_modules/p/a.js': route(''),
    });
    expect(result.ok).toBe(true);
    expect(result.detail).toBeUndefined();
  });

  it('runs in the default gate and keeps exit code 0 with a note', async () => {
    const dir = service({ 'src/route.ts': route('') });
    const out: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => (out.push(String(chunk)), true));
    const code = await main(['--skip', 'http,ui,contract,repo', dir]);
    write.mockRestore();
    expect(code).toBe(0);
    expect(out.join('')).toContain('tool-prefix');
    expect(out.join('')).toContain('src/route.ts:1');
  });
});
