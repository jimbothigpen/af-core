import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { catalogue } from '../../core/src/contract/catalogue.js';
import { checkAlignment } from '../src/alignment.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function service(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'alignment-work-'));
  dirs.push(dir);
  for (const [file, text] of Object.entries({ 'package.json': '{"name":"af-example"}', ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}
const part = (id: string) => catalogue.find((entry) => entry.id === id)!;

it('needs no answer for absent work; adding hand-written work makes the check ask', () => {
  const entries = [part('db-full-text-search')];
  const dir = service();
  expect(checkAlignment(dir, entries).errors).toEqual([]);
  expect(checkAlignment(dir, entries).entries[0]!.state).toBe('not-applicable');
  writeFileSync(join(dir, 'search.ts'), 'db.query("SELECT ts_rank(document, query) FROM documents");');
  const report = checkAlignment(dir, entries);
  expect(report.errors.some((error) => error.includes('db-full-text-search'))).toBe(true);
});

it('reports old noPlace and exception answers as removable when work is absent', () => {
  for (const alignment of [
    { noPlace: { 'db-full-text-search': 'No search.' } },
    { exceptions: [{ id: 'db-full-text-search', reason: 'custom', coreLacks: 'special', approvedBy: 'operator', files: [] }] },
  ]) {
    const report = checkAlignment(service({ 'af-verify.json': JSON.stringify({ alignment }) }), [part('db-full-text-search')]);
    expect(report.errors.join('\n')).toMatch(/remove/i);
  }
});

it('counts contract catalogue use in a test', () => {
  const report = checkAlignment(service({
    'test/standard.test.ts': 'import { catalogue } from "@agent-fabric/core/contract"; const ids = new Set(catalogue.map(item => item.id)); void ids;',
  }), [part('capability-catalogue')]);
  expect(report.entries[0]!.state).toBe('used');
  expect(report.errors).toEqual([]);
});

it('fails closed for source parse errors', () => {
  const report = checkAlignment(service({ 'broken.ts': 'export const value = ;' }), [part('db-full-text-search')]);
  expect(report.errors.join('\n')).toMatch(/broken.ts.*pars|pars.*broken.ts/i);
});

it('always asks for embedded agents, chat, A2A, models and settings including helper roles', () => {
  const ids = ['agent-runner', 'agent-definitions', 'settings-agent', 'data-agent', 'a2a-server', 'ui-assistant', 'ai-roles', 'settings-schema', 'settings-store', 'settings-routes', 'model-catalogue', 'model-provider-routes', 'model-role-routes', 'model-specialists'];
  for (const id of ids) {
    const entry = part(id);
    expect(entry.everyService, id).toBe(true);
    expect(checkAlignment(service(), [entry]).entries[0]!.state, id).toBe('unanswered');
  }
});
