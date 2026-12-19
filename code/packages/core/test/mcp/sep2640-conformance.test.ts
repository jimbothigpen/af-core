/**
 * SEP-2640 (Skills extension) Final wire conformance fixtures.
 *
 * Pinned spec: modelcontextprotocol/modelcontextprotocol commit
 * 2eb3a8e345aaee53461a3c5c5f6900659d3ecb27, seps/2640-skills-extension.md.
 *
 * The fixtures in test/fixtures/sep2640 are hand-authored from that text.
 * Nothing here imports or calls src/mcp/skills.ts: the validator below checks
 * wire SHAPE only and runs against the fixtures, never the live serializer.
 * Wire digest form is `sha256:{64 lowercase hex}`; it is not the bare internal
 * sha256 hex used by the pre-Final catalog.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'sep2640');

function loadJson<T = any>(name: string): T {
  return JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as T;
}

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//;
const MAX_RESOURCES = 512;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Skill name recoverable from a `<scheme>://<skill-path>/SKILL.md` URI. */
function skillNameFromUri(uri: string): string | undefined {
  const m = /^[a-z][a-z0-9+.-]*:\/\/(.+)\/SKILL\.md$/.exec(uri);
  if (!m) return undefined;
  const segs = m[1]!.split('/');
  return segs[segs.length - 1];
}

/** Shape-only validation of one skills/list or skills/get entry. Returns error strings. */
function validateEntry(entry: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(entry)) return ['entry must be an object'];

  const uri = entry.uri;
  if (typeof uri !== 'string' || !SCHEME_RE.test(uri)) errors.push('uri must be a string with a scheme');
  else if (!uri.endsWith('/SKILL.md')) errors.push('uri must end with /SKILL.md');

  const fm = entry.frontmatter;
  if (!isPlainObject(fm)) {
    errors.push('frontmatter must be a JSON object');
  } else {
    if (typeof fm.name !== 'string' || fm.name === '') errors.push('frontmatter.name must be a non-empty string');
    if (typeof fm.description !== 'string' || fm.description === '') {
      errors.push('frontmatter.description must be a non-empty string');
    }
    if (typeof uri === 'string' && typeof fm.name === 'string') {
      const fromUri = skillNameFromUri(uri);
      if (fromUri !== undefined && fromUri !== fm.name) errors.push('uri final path segment must equal frontmatter.name');
    }
  }

  const res = entry.resources;
  if (res === undefined) {
    errors.push('resources is required');
  } else if (res === 'dynamic') {
    // explicit marker for unverifiable content; nothing further to check
  } else if (!Array.isArray(res)) {
    errors.push('resources must be an array or the string "dynamic"');
  } else {
    if (res.length > MAX_RESOURCES) errors.push(`resources exceeds ${MAX_RESOURCES} entries`);
    const seen = new Set<string>();
    let total = 0;
    res.forEach((r, i) => {
      if (!isPlainObject(r)) {
        errors.push(`resources[${i}] must be an object`);
        return;
      }
      if (typeof r.uri !== 'string' || !SCHEME_RE.test(r.uri)) errors.push(`resources[${i}].uri must be a string with a scheme`);
      else if (seen.has(r.uri)) errors.push(`resources[${i}].uri is duplicated`);
      else seen.add(r.uri);
      if (typeof r.digest !== 'string' || !DIGEST_RE.test(r.digest)) {
        errors.push(`resources[${i}].digest must match sha256:<64 lowercase hex>`);
      }
      if (typeof r.size !== 'number' || !Number.isInteger(r.size) || r.size < 0) {
        errors.push(`resources[${i}].size must be a non-negative integer`);
      } else {
        total += r.size;
      }
    });
    if (typeof uri === 'string' && !seen.has(uri)) errors.push('resources must include an entry for the skill uri (SKILL.md)');
    if (total > MAX_TOTAL_BYTES) errors.push('sum of resources[].size exceeds 16 MiB');
  }
  return errors;
}

function validateListResult(msg: unknown): string[] {
  if (!isPlainObject(msg) || !isPlainObject(msg.result)) return ['missing result'];
  const skills = msg.result.skills;
  if (!Array.isArray(skills)) return ['result.skills must be an array'];
  return skills.flatMap((s, i) => validateEntry(s).map((e) => `skills[${i}]: ${e}`));
}

function validateGetResult(msg: unknown): string[] {
  if (!isPlainObject(msg) || !isPlainObject(msg.result)) return ['missing result'];
  if ('nextCursor' in msg.result) return ['skills/get result carries no pagination cursor'];
  return validateEntry(msg.result.skill);
}

const sha256Wire = (b: Buffer): string => `sha256:${createHash('sha256').update(b).digest('hex')}`;

describe('SEP-2640 Final wire conformance (fixtures only)', () => {
  describe('valid Final entries', () => {
    it('skills/list fixture validates', () => {
      expect(validateListResult(loadJson('valid-skills-list.json'))).toEqual([]);
    });

    it('skills/get fixture validates', () => {
      expect(validateGetResult(loadJson('valid-skills-get.json'))).toEqual([]);
    });

    it('list entry encodes object frontmatter and resources[{uri,digest,size}] with SKILL.md and a support file', () => {
      const entry = loadJson('valid-skills-list.json').result.skills[0];
      expect(isPlainObject(entry.frontmatter)).toBe(true);
      expect(entry.files).toBeUndefined();
      expect(entry.resources.map((r: { uri: string }) => r.uri)).toEqual([
        'skill://pdf-processing/SKILL.md',
        'skill://pdf-processing/references/FORMS.md',
      ]);
      for (const r of entry.resources) {
        expect(Object.keys(r).sort()).toEqual(['digest', 'size', 'uri']);
        expect(r.digest).toMatch(DIGEST_RE);
      }
    });

    it('accepts the explicit "dynamic" resources marker', () => {
      const dynamic = loadJson('valid-skills-list.json').result.skills[1];
      expect(dynamic.resources).toBe('dynamic');
      expect(validateEntry(dynamic)).toEqual([]);
    });

    it('list and get entries for the same skill are identical', () => {
      expect(loadJson('valid-skills-get.json').result.skill).toEqual(loadJson('valid-skills-list.json').result.skills[0]);
    });
  });

  describe('old / invalid shapes are rejected', () => {
    const { entries } = loadJson<{ entries: Record<string, unknown> }>('invalid-old-shape.json');
    const expectedError: Record<string, string> = {
      'old-full': 'frontmatter must be a JSON object',
      'string-frontmatter-only': 'frontmatter must be a JSON object',
      'files-instead-of-resources': 'resources is required',
      'sha256-key-in-resources': 'digest must match',
      'bare-hex-digest': 'digest must match',
      'uppercase-hex-digest': 'digest must match',
      'short-digest': 'digest must match',
      'missing-size': 'size must be a non-negative integer',
      'missing-resources': 'resources is required',
      'resources-bad-string': 'array or the string "dynamic"',
      'resources-omit-skill-md': 'must include an entry for the skill uri',
      'frontmatter-name-mismatch': 'must equal frontmatter.name',
    };

    it('every invalid fixture has an expected error and vice versa', () => {
      expect(Object.keys(entries).sort()).toEqual(Object.keys(expectedError).sort());
    });

    for (const [name, entry] of Object.entries(entries)) {
      it(`rejects ${name}`, () => {
        const errors = validateEntry(entry);
        expect(errors.length).toBeGreaterThan(0);
        expect(errors.join('\n')).toContain(expectedError[name]);
      });
    }

    it('the old files[{uri,size,sha256}] + string frontmatter entry fails as a list result too', () => {
      const msg = { result: { skills: [entries['old-full']] } };
      expect(validateListResult(msg).length).toBeGreaterThan(0);
    });
  });

  describe('direct-URI retrieval matches manifest digests', () => {
    const retrieval = loadJson<{
      cases: { uri: string; contentFile: string; digest: string; size: number }[];
    }>('retrieval.json');
    const manifest = loadJson('valid-skills-get.json').result.skill.resources as {
      uri: string;
      digest: string;
      size: number;
    }[];

    it('retrieval cases cover SKILL.md and a support file', () => {
      expect(retrieval.cases.map((c) => c.uri)).toEqual([
        'skill://pdf-processing/SKILL.md',
        'skill://pdf-processing/references/FORMS.md',
      ]);
    });

    for (const c of retrieval.cases) {
      it(`bytes served for ${c.uri} match the manifest digest and size`, () => {
        const bytes = readFileSync(path.join(FIXTURES, c.contentFile));
        const entry = manifest.find((r) => r.uri === c.uri);
        expect(entry).toBeDefined();
        expect(sha256Wire(bytes)).toBe(entry!.digest);
        expect(bytes.byteLength).toBe(entry!.size);
        expect(c.digest).toBe(entry!.digest);
        expect(c.size).toBe(entry!.size);
      });
    }

    it('a tampered read fails verification against the manifest', () => {
      const bytes = readFileSync(path.join(FIXTURES, retrieval.cases[1]!.contentFile));
      const tampered = Buffer.concat([bytes, Buffer.from('x')]);
      expect(sha256Wire(tampered)).not.toBe(manifest[1]!.digest);
      expect(tampered.byteLength).not.toBe(manifest[1]!.size);
    });

    it('SKILL.md bytes carry YAML frontmatter matching the manifest entry', () => {
      const text = readFileSync(path.join(FIXTURES, retrieval.cases[0]!.contentFile), 'utf8');
      expect(text.startsWith('---\n')).toBe(true);
      expect(text).toContain('name: pdf-processing\n');
      expect(text).toContain('description: Extract, fill, and assemble PDF documents\n');
    });
  });
});
