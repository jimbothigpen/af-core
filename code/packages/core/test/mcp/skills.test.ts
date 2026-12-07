import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createMcpHandler } from '../../src/mcp/server.js';
import {
  SKILL_INDEX_URI,
  createSkillProvider,
  isSupportPath,
  mimeTypeForPath,
  parseSkillMetadata,
  resolveSkillSegments,
  type SkillDefinition,
} from '../../src/mcp/skills.js';

const ENDPOINT = 'http://localhost/api/mcp';

const inMemorySkills: SkillDefinition[] = [
  {
    name: 'research',
    description: 'Evidence-first research workflow',
    body: '# Research\n\nGather sources before writing.',
    files: [
      { path: 'scripts/collect.sh', content: '#!/bin/sh\necho collect' },
      { path: 'references/sources.md', content: '# Sources\n- example' },
    ],
  },
  {
    name: 'writing',
    description: 'Drafting and editing guidance',
    body: '# Writing\n\nPrefer short sentences.',
  },
];

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function rpc(
  handler: (request: Request) => Promise<Response>,
  body: Record<string, unknown>,
): Promise<JsonRpcResponse> {
  const response = await handler(
    new Request(ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer token',
      },
      body: JSON.stringify(body),
    }),
  );
  return (await response.json()) as JsonRpcResponse;
}

function handlerWithSkills(provider: Awaited<ReturnType<typeof createSkillProvider>>) {
  return createMcpHandler({
    name: 'af-test',
    version: '1.0.0',
    authenticate: () => ({ subject: 'user-1', scopes: [], authMethod: 'api_key' }),
    tools: [
      {
        name: 'noop',
        description: 'No-op',
        inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        handler: () => ({ ok: true }),
      },
    ],
    skills: provider,
  });
}

async function listResources(handler: (request: Request) => Promise<Response>) {
  const body = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'resources/list', params: {} });
  return (body.result as { resources: { uri: string; name: string; mimeType?: string }[] }).resources;
}

async function readResource(handler: (request: Request) => Promise<Response>, uri: string) {
  const body = await rpc(handler, { jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri } });
  return body;
}

function firstContent(body: JsonRpcResponse): { uri: string; mimeType?: string; text: string } {
  const result = body.result as { contents: { uri: string; mimeType?: string; text: string }[] };
  return result.contents[0]!;
}

describe('skill path helpers', () => {
  it('resolves plain relative paths', () => {
    expect(resolveSkillSegments('scripts/run.sh')).toEqual(['scripts', 'run.sh']);
    expect(resolveSkillSegments('/references/a.md')).toEqual(['references', 'a.md']);
  });

  it('rejects traversal and encoded separators', () => {
    expect(() => resolveSkillSegments('../secret')).toThrow(/traversal/i);
    expect(() => resolveSkillSegments('scripts/../../secret')).toThrow(/traversal/i);
    expect(() => resolveSkillSegments('scripts/..%2f..%2fsecret')).toThrow(/traversal/i);
    expect(() => resolveSkillSegments('scripts/%2e%2e%2fsecret')).toThrow(/traversal/i);
    expect(() => resolveSkillSegments('scripts\\evil')).toThrow(/traversal/i);
    expect(() => resolveSkillSegments('')).toThrow(/empty/i);
  });

  it('only allows scripts/ and references/ support paths', () => {
    expect(isSupportPath('scripts/a.sh')).toBe(true);
    expect(isSupportPath('references/a.md')).toBe(true);
    expect(isSupportPath('other/a.md')).toBe(false);
    expect(isSupportPath('SKILL.md')).toBe(false);
  });

  it('maps extensions to MIME types', () => {
    expect(mimeTypeForPath('a.md')).toBe('text/markdown');
    expect(mimeTypeForPath('a.sh')).toBe('text/x-shellscript');
    expect(mimeTypeForPath('a.json')).toBe('application/json');
    expect(mimeTypeForPath('a.unknownext')).toBe('text/plain');
  });

  it('parses YAML frontmatter and falls back to the first body line', () => {
    expect(parseSkillMetadata('---\nname: custom\ndescription: From frontmatter\n---\n# Body', 'dir')).toEqual({
      name: 'custom',
      description: 'From frontmatter',
    });
    expect(parseSkillMetadata('# Heading\n\nFirst real line.\nMore.', 'dir')).toEqual({
      name: 'dir',
      description: 'First real line.',
    });
  });
});

describe('SEP-2640 skill provider (in-memory)', () => {
  it('registers an index resource and one resource per skill body', async () => {
    const provider = await createSkillProvider({ skills: inMemorySkills });
    const handler = handlerWithSkills(provider);
    const resources = await listResources(handler);
    const uris = resources.map((resource) => resource.uri);
    expect(uris).toContain(SKILL_INDEX_URI);
    expect(uris).toContain('skill://research/SKILL.md');
    expect(uris).toContain('skill://writing/SKILL.md');
    expect(uris).toContain('skill://research/scripts/collect.sh');
    expect(uris).toContain('skill://research/references/sources.md');
  });

  it('serves a compact index of { name, description, uri }', async () => {
    const provider = await createSkillProvider({ skills: inMemorySkills });
    const handler = handlerWithSkills(provider);
    const content = firstContent(await readResource(handler, SKILL_INDEX_URI));
    expect(content.mimeType).toBe('application/json');
    expect(content.text).not.toContain('\n');
    expect(JSON.parse(content.text)).toEqual([
      { name: 'research', description: 'Evidence-first research workflow', uri: 'skill://research/SKILL.md' },
      { name: 'writing', description: 'Drafting and editing guidance', uri: 'skill://writing/SKILL.md' },
    ]);
    expect(provider.index()).toBe(content.text);
  });

  it('serves skill://<name>/SKILL.md', async () => {
    const provider = await createSkillProvider({ skills: inMemorySkills });
    const handler = handlerWithSkills(provider);
    const content = firstContent(await readResource(handler, 'skill://research/SKILL.md'));
    expect(content.uri).toBe('skill://research/SKILL.md');
    expect(content.mimeType).toBe('text/markdown');
    expect(content.text).toBe(inMemorySkills[0]!.body);
  });

  it('serves scripts/ and references/ files with MIME types', async () => {
    const provider = await createSkillProvider({ skills: inMemorySkills });
    const handler = handlerWithSkills(provider);
    const script = firstContent(await readResource(handler, 'skill://research/scripts/collect.sh'));
    expect(script.text).toBe('#!/bin/sh\necho collect');
    expect(script.mimeType).toBe('text/x-shellscript');
    const reference = firstContent(await readResource(handler, 'skill://research/references/sources.md'));
    expect(reference.text).toBe('# Sources\n- example');
    expect(reference.mimeType).toBe('text/markdown');
  });

  it('rejects path traversal in resource reads', async () => {
    const provider = await createSkillProvider({ skills: inMemorySkills });
    const handler = handlerWithSkills(provider);
    for (const uri of [
      'skill://research/scripts/..%2f..%2fsecret',
      'skill://research/references/%2e%2e%2fSKILL.md',
    ]) {
      const body = await readResource(handler, uri);
      expect(body.error, uri).toBeDefined();
      expect(body.error!.message, uri).toMatch(/traversal|not found/i);
    }
  });

  it('rejects unknown skills and non-support paths', async () => {
    const provider = await createSkillProvider({ skills: inMemorySkills });
    const handler = handlerWithSkills(provider);
    const unknown = await readResource(handler, 'skill://missing/SKILL.md');
    expect(unknown.error?.message).toMatch(/Unknown skill/);
    const disallowed = await readResource(handler, 'skill://research/other/file.txt');
    expect(disallowed.error?.message).toMatch(/must live under scripts\/ or references\//);
  });

  it('rejects duplicate skill names and invalid names at build time', async () => {
    await expect(
      createSkillProvider({ skills: [inMemorySkills[0]!, inMemorySkills[0]!] }),
    ).rejects.toThrow(/Duplicate skill name/);
    await expect(
      createSkillProvider({ skills: [{ name: '../evil', description: 'x', body: 'x' }] }),
    ).rejects.toThrow(/Invalid skill name/);
    await expect(
      createSkillProvider({
        skills: [{ name: 'ok', description: 'x', body: 'x', files: [{ path: 'other/a.txt', content: '' }] }],
      }),
    ).rejects.toThrow(/must live under scripts\/ or references\//);
  });
});

describe('SEP-2640 skill provider (filesystem)', () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'af-core-skills-'));
    const research = path.join(root, 'research');
    await mkdir(path.join(research, 'scripts', 'nested'), { recursive: true });
    await mkdir(path.join(research, 'references'), { recursive: true });
    await writeFile(
      path.join(research, 'SKILL.md'),
      '---\nname: research\ndescription: Filesystem research skill\n---\n# Research\n\nBody from disk.',
      'utf8',
    );
    await writeFile(path.join(research, 'scripts', 'run.sh'), '#!/bin/sh\necho disk', 'utf8');
    await writeFile(path.join(research, 'scripts', 'nested', 'deep.py'), 'print("deep")', 'utf8');
    await writeFile(path.join(research, 'references', 'brief.md'), '# Brief', 'utf8');

    // A directory without SKILL.md must be ignored.
    await mkdir(path.join(root, 'ignored'), { recursive: true });
    await writeFile(path.join(root, 'ignored', 'notes.txt'), 'ignored', 'utf8');
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('loads skills from <skill>/SKILL.md and lists support files', async () => {
    const provider = await createSkillProvider({ directory: root });
    expect(provider.skills).toEqual([
      { name: 'research', description: 'Filesystem research skill', uri: 'skill://research/SKILL.md' },
    ]);
    const handler = handlerWithSkills(provider);
    const uris = (await listResources(handler)).map((resource) => resource.uri);
    expect(uris).toContain('skill://research/SKILL.md');
    expect(uris).toContain('skill://research/scripts/run.sh');
    expect(uris).toContain('skill://research/scripts/nested/deep.py');
    expect(uris).toContain('skill://research/references/brief.md');
    expect(uris.some((uri) => uri.includes('ignored'))).toBe(false);
  });

  it('reads the body and support files from disk', async () => {
    const provider = await createSkillProvider({ directory: root });
    const handler = handlerWithSkills(provider);
    const body = firstContent(await readResource(handler, 'skill://research/SKILL.md'));
    expect(body.text).toContain('Body from disk.');
    const script = firstContent(await readResource(handler, 'skill://research/scripts/run.sh'));
    expect(script.text).toBe('#!/bin/sh\necho disk');
    const deep = firstContent(await readResource(handler, 'skill://research/scripts/nested/deep.py'));
    expect(deep.mimeType).toBe('text/x-python');
  });

  it('rejects path traversal that escapes the skill root', async () => {
    const provider = await createSkillProvider({ directory: root });
    const handler = handlerWithSkills(provider);
    const body = await readResource(handler, 'skill://research/scripts/..%2f..%2f..%2fetc%2fpasswd');
    expect(body.error).toBeDefined();
    expect(body.error!.message).toMatch(/traversal/i);
  });

  it('reports a missing support file as an error', async () => {
    const provider = await createSkillProvider({ directory: root });
    const handler = handlerWithSkills(provider);
    const body = await readResource(handler, 'skill://research/references/absent.md');
    expect(body.error?.message).toMatch(/not found/);
  });
});
