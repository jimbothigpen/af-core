/**
 * Runs the REAL skill serializer (src/mcp/skills.ts) against the hand-authored
 * SEP-2640 Final fixtures in test/fixtures/sep2640 (S01). Pinned spec:
 * modelcontextprotocol/modelcontextprotocol 2eb3a8e345aaee53461a3c5c5f6900659d3ecb27.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createMcpHandler } from '../../src/mcp/server.js';
import {
  createSkillProvider,
  parseSkillFrontmatter,
  sha256HexToWireDigest,
  toSkillWireEntry,
  wireDigestToSha256Hex,
  type SkillCatalogEntry,
  type SkillDefinition,
  type SkillProvider,
} from '../../src/mcp/skills.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'sep2640');
const CONTENT_ROOT = path.join(FIXTURES, 'content');
const ENDPOINT = 'http://localhost/api/mcp';

const loadJson = (name: string): any => JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8'));
const readContent = (relative: string): string => readFileSync(path.join(CONTENT_ROOT, relative), 'utf8');

const validList = loadJson('valid-skills-list.json');
const validGet = loadJson('valid-skills-get.json');
const oldShape = loadJson('invalid-old-shape.json');

// The fixture's first list entry is the only one this provider can serve: the second is a
// nested-path `"dynamic"` skill that the flat-name provider has no way to express.
const fixtureEntry = validList.result.skills[0];

const memorySkill: SkillDefinition = {
  name: 'pdf-processing',
  description: 'Extract, fill, and assemble PDF documents',
  body: readContent('pdf-processing/SKILL.md'),
  files: [{ path: 'references/FORMS.md', content: readContent('pdf-processing/references/FORMS.md') }],
};

interface RpcResponse {
  result?: any;
  error?: { code: number; message: string };
}

async function call(handler: (r: Request) => Promise<Response>, method: string, params: object = {}): Promise<RpcResponse> {
  const response = await handler(
    new Request(ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
  return (await response.json()) as RpcResponse;
}

function handlerFor(provider: SkillProvider) {
  return createMcpHandler({
    name: 'af-test',
    version: '1.0.0',
    authenticate: () => ({ subject: 'user-1', scopes: [], authMethod: 'api_key' }),
    tools: [],
    skills: provider,
  });
}

/** Shape-only Final validator (types, required keys, digest form). Mirrors the S01 conformance validator. */
function finalErrors(entry: any): string[] {
  const errors: string[] = [];
  if (typeof entry !== 'object' || entry === null) return ['not an object'];
  if (typeof entry.uri !== 'string' || !entry.uri.endsWith('/SKILL.md')) errors.push('uri');
  if (typeof entry.frontmatter !== 'object' || entry.frontmatter === null || Array.isArray(entry.frontmatter)) {
    errors.push('frontmatter must be a JSON object');
  }
  if (entry.resources !== 'dynamic') {
    if (!Array.isArray(entry.resources)) errors.push('resources is required');
    else {
      for (const r of entry.resources) {
        if (!/^sha256:[0-9a-f]{64}$/.test(r?.digest ?? '')) errors.push('digest form');
        if (!Number.isInteger(r?.size) || r.size < 0) errors.push('size');
      }
      if (!entry.resources.some((r: any) => r?.uri === entry.uri)) errors.push('SKILL.md resource missing');
    }
  }
  return errors;
}

const sources: [string, () => Promise<SkillProvider>][] = [
  ['memory', () => createSkillProvider({ skills: [memorySkill] })],
  ['filesystem', () => createSkillProvider({ directory: CONTENT_ROOT })],
];

describe('SEP-2640 Final serializer vs S01 fixtures', () => {
  for (const [kind, build] of sources) {
    describe(`${kind} source`, () => {
      it('skills/list result equals the Final fixture entry', async () => {
        const handler = handlerFor(await build());
        const res = await call(handler, 'skills/list');
        expect(res.error).toBeUndefined();
        expect(res.result).toEqual({ resultType: 'complete', skills: [fixtureEntry] });
        expect(finalErrors(res.result.skills[0])).toEqual([]);
      });

      it('skills/get result equals the Final fixture (by uri and by name)', async () => {
        const handler = handlerFor(await build());
        const byUri = await call(handler, 'skills/get', { uri: 'skill://pdf-processing/SKILL.md' });
        expect(byUri.result).toEqual(validGet.result);
        const byName = await call(handler, 'skills/get', { name: 'pdf-processing' });
        expect(byName.result).toEqual(validGet.result);
      });

      it('wire carries no old-shape keys', async () => {
        const handler = handlerFor(await build());
        const { skills } = (await call(handler, 'skills/list')).result;
        for (const entry of skills) {
          expect(Object.keys(entry).sort()).toEqual(['frontmatter', 'resources', 'uri']);
          for (const r of entry.resources) expect(Object.keys(r).sort()).toEqual(['digest', 'size', 'uri']);
        }
      });

      it('resources/read bytes match the wire digest and size', async () => {
        const handler = handlerFor(await build());
        const { skill } = (await call(handler, 'skills/get', { name: 'pdf-processing' })).result;
        for (const r of skill.resources) {
          const read = await call(handler, 'resources/read', { uri: r.uri });
          const bytes = Buffer.from(read.result.contents[0].text, 'utf8');
          expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(r.digest);
          expect(bytes.byteLength).toBe(r.size);
        }
      });
    });
  }

  it('in-process list()/get() keep the internal shape, and that shape fails the Final validator', async () => {
    const provider = await createSkillProvider({ skills: [memorySkill] });
    const [internal] = await provider.list(undefined);
    expect(typeof internal!.frontmatter).toBe('string');
    expect(internal!.files.map((f) => f.path)).toEqual(['SKILL.md', 'references/FORMS.md']);
    expect(internal!.files[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await provider.get('pdf-processing', undefined)).toEqual(internal);
    expect(finalErrors(internal).length).toBeGreaterThan(0);
    // the S01 old-shape fixture carries the same keys the internal entry has
    expect(finalErrors(oldShape.entries['old-full']).length).toBeGreaterThan(0);
  });

  it('toSkillWireEntry maps an internal entry to the fixture', async () => {
    const provider = await createSkillProvider({ skills: [memorySkill] });
    const [internal] = await provider.list(undefined);
    expect(toSkillWireEntry(internal!)).toEqual(fixtureEntry);
  });
});

describe('digest conversions', () => {
  const hex = 'a'.repeat(64);

  it('converts hex <-> wire digest both ways', () => {
    expect(sha256HexToWireDigest(hex)).toBe(`sha256:${hex}`);
    expect(wireDigestToSha256Hex(`sha256:${hex}`)).toBe(hex);
    expect(wireDigestToSha256Hex(sha256HexToWireDigest(hex))).toBe(hex);
  });

  it('rejects mixing the two forms', () => {
    expect(() => sha256HexToWireDigest(`sha256:${hex}`)).toThrow();
    expect(() => wireDigestToSha256Hex(hex)).toThrow();
    expect(() => sha256HexToWireDigest(hex.toUpperCase())).toThrow();
    expect(() => wireDigestToSha256Hex(`sha256:${hex.toUpperCase()}`)).toThrow();
    expect(() => sha256HexToWireDigest('abc')).toThrow();
    expect(() => wireDigestToSha256Hex('sha512:' + hex)).toThrow();
  });
});

describe('parseSkillFrontmatter', () => {
  it('keeps every author-written field, nested values included', () => {
    expect(parseSkillFrontmatter('name: x\ndescription: d\nlicense: MIT\nmetadata:\n  version: "2.1.0"\n  tags: [a, b]\n')).toEqual({
      name: 'x',
      description: 'd',
      license: 'MIT',
      metadata: { version: '2.1.0', tags: ['a', 'b'] },
    });
  });

  it('does not turn timestamps into dates', () => {
    expect(parseSkillFrontmatter('name: x\ndescription: d\nreleased: 2026-12-19\n').released).toBe('2026-12-19');
  });

  it.each([
    ['custom tags', 'name: x\ndescription: d\nv: !!js/function "function(){}"\n'],
    ['duplicate keys', 'name: x\nname: y\ndescription: d\n'],
    ['a scalar document', 'just text'],
    ['a sequence document', '- a\n- b\n'],
    ['an empty document', ''],
    ['broken YAML', 'name: [unterminated\n'],
    ['non-finite numbers', 'name: x\ndescription: d\nn: .inf\n'],
    ['unsafe integers', 'name: x\ndescription: d\nn: 12345678901234567890\n'],
    ['oversized blocks', `name: x\ndescription: ${'a'.repeat(70_000)}\n`],
    [
      'alias expansion',
      'name: x\ndescription: d\na: &a [0,0,0,0,0,0,0,0,0,0]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\nd: [*c,*c,*c,*c,*c,*c,*c,*c,*c,*c]\n',
    ],
  ])('rejects %s', (_label, raw) => {
    expect(() => parseSkillFrontmatter(raw)).toThrow();
  });
});

describe('skills that cannot be served conformantly', () => {
  const ok = memorySkill;
  const noFrontmatter: SkillDefinition = { name: 'plain', description: 'No frontmatter', body: '# Plain' };
  const badYaml: SkillDefinition = {
    name: 'broken',
    description: 'Broken',
    body: '---\nname: broken\ndescription: [oops\n---\n# Broken',
  };
  const mismatch: SkillDefinition = {
    name: 'mismatch',
    description: 'Mismatch',
    body: '---\nname: other\ndescription: Mismatch\n---\n# M',
  };
  const missingDescription: SkillDefinition = { name: 'nodesc', description: 'x', body: '---\nname: nodesc\n---\n# N' };

  it('are omitted from skills/list, never served lossily', async () => {
    const provider = await createSkillProvider({ skills: [ok, noFrontmatter, mismatch, missingDescription] });
    const res = await call(handlerFor(provider), 'skills/list');
    expect(res.result.skills.map((s: any) => s.frontmatter.name)).toEqual(['pdf-processing']);
  });

  it.each([
    ['plain', /no YAML frontmatter/],
    ['mismatch', /must equal the skill name/],
    ['nodesc', /frontmatter\.description/],
  ])('skills/get %s returns InvalidParams with a clear reason', async (name, message) => {
    const provider = await createSkillProvider({ skills: [ok, noFrontmatter, mismatch, missingDescription] });
    const res = await call(handlerFor(provider), 'skills/get', { name });
    expect(res.error?.code).toBe(-32602);
    expect(res.error?.message).toMatch(message);
  });

  it('rejects invalid YAML frontmatter at provider load time', async () => {
    await expect(createSkillProvider({ skills: [badYaml] })).rejects.toThrow(/invalid YAML frontmatter/);
  });

  it('toSkillWireEntry still rejects invalid YAML frontmatter', () => {
    const entry: SkillCatalogEntry = {
      name: 'broken',
      description: 'Broken',
      uri: 'skill://broken/SKILL.md',
      frontmatter: 'name: broken\ndescription: [oops',
      files: [],
    };
    expect(() => toSkillWireEntry(entry)).toThrow(/invalid YAML frontmatter/);
  });

  it('toSkillWireEntry requires frontmatter.name to be the final segment of a namespaced path (SEP-2640)', () => {
    const entry = (name: string): SkillCatalogEntry => ({
      name: 'af-mmry/recall',
      description: 'd',
      uri: 'skill://af-mmry/recall/SKILL.md',
      frontmatter: `name: ${name}\ndescription: d`,
      files: [],
    });
    expect(toSkillWireEntry(entry('recall')).uri).toBe('skill://af-mmry/recall/SKILL.md');
    expect(() => toSkillWireEntry(entry('af-mmry/recall'))).toThrow(/must equal the skill name/);
  });

  it('toSkillWireEntry throws for an internal entry without frontmatter', () => {
    const entry: SkillCatalogEntry = { name: 'plain', description: 'd', uri: 'skill://plain/SKILL.md', files: [] };
    expect(() => toSkillWireEntry(entry)).toThrow(/no YAML frontmatter/);
  });

  it('still serves their bytes via resources/read and the compact index', async () => {
    const provider = await createSkillProvider({ skills: [noFrontmatter] });
    const handler = handlerFor(provider);
    const read = await call(handler, 'resources/read', { uri: 'skill://plain/SKILL.md' });
    expect(read.result.contents[0].text).toBe('# Plain');
    expect(JSON.parse(provider.index(undefined)).map((s: any) => s.name)).toEqual(['plain']);
  });
});
