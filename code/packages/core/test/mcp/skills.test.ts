import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createMcpHandler } from '../../src/mcp/server.js';
import {
  SKILL_INDEX_URI,
  SKILLS_EXTENSION_ID,
  createSkillProvider,
  isSupportPath,
  mimeTypeForPath,
  parseSkillMetadata,
  resolveSkillSegments,
  type SkillCatalogEntry,
  type SkillWireEntry,
  type SkillDefinition,
  type LazySkillSource,
  type SkillReadEvent,
} from '../../src/mcp/skills.js';

const ENDPOINT = 'http://localhost/api/mcp';

const inMemorySkills: SkillDefinition[] = [
  {
    name: 'research',
    description: 'Evidence-first research workflow',
    body: '---\nname: research\ndescription: Evidence-first research workflow\n---\n# Research\n\nGather sources before writing.',
    files: [
      { path: 'scripts/collect.sh', content: '#!/bin/sh\necho collect' },
      { path: 'references/sources.md', content: '# Sources\n- example' },
    ],
  },
  {
    name: 'writing',
    description: 'Drafting and editing guidance',
    body: '---\nname: writing\ndescription: Drafting and editing guidance\n---\n# Writing\n\nPrefer short sentences.',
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
  token = 'token',
): Promise<JsonRpcResponse> {
  const response = await handler(
    new Request(ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    }),
  );
  return (await response.json()) as JsonRpcResponse;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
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

describe('MCP v2 migration', () => {
  it('ships the maintained server instead of the v1 runtime', async () => {
    const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(manifest.dependencies['@modelcontextprotocol/server']).toBe('^2.6.0');
    expect(manifest.dependencies['@modelcontextprotocol/sdk']).toBeUndefined();
    expect(manifest.devDependencies['@modelcontextprotocol/sdk']).toBeDefined();
  });

  it('lets a v1 client connect, list tools and authorized skills, and call a tool', async () => {
    const provider = await createSkillProvider({ skills: [...inMemorySkills, {
      name: 'private', description: 'Private', scopes: ['private'],
      body: '---\nname: private\ndescription: Private\n---\nPrivate',
    }] });
    const handler = handlerWithSkills(provider);
    const client = new Client({ name: 'v1-client', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
      fetch: async (input, init) => handler(new Request(input, init)),
    });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['noop']);
      const skills = await client.request({ method: 'skills/list', params: {} }, z.object({
        resultType: z.literal('complete'), skills: z.array(z.object({ uri: z.string() }).passthrough()),
      }));
      expect(skills.skills.map((skill) => skill.uri)).toEqual(['skill://research/SKILL.md', 'skill://writing/SKILL.md']);
      expect(await client.callTool({ name: 'noop', arguments: {} })).toEqual({ content: [{ type: 'text', text: '{"ok":true}' }] });
    } finally {
      await client.close();
    }
  });
});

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
    expect(mimeTypeForPath('a.docx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x80, 0x81]))).toBe(
      'application/octet-stream',
    );
    expect(mimeTypeForPath('a.unknownext', Buffer.from('hello UTF-8 ✓', 'utf8'))).toBe('text/plain');
    expect(mimeTypeForPath('a.md', Buffer.from([0xff, 0xfe]))).toBe('text/markdown');
  });

  it.each(['5', 'null', 'false', '{ read: true }', '[skills:read, 5]'])('rejects invalid scope value %s', (value) => {
    expect(() => parseSkillMetadata(`---\nscopes: ${value}\n---\n# Body`, 'scoped')).toThrow(/scopes must be/);
  });

  it.each(['name: [broken', '- not-a-mapping'])('names the skill when frontmatter is invalid: %s', (yaml) => {
    expect(() => parseSkillMetadata(`---\n${yaml}\n---\n# Body`, 'scoped')).toThrow(/Skill "scoped": invalid YAML frontmatter/);
  });

  it('combines frontmatter scope aliases', () => {
    const body = '---\nscopes: [a]\nrequiredScopes:\n  - b\nrequired_scopes: c, d\n---\n# Body';
    expect(parseSkillMetadata(body, 'scoped').scopes).toEqual(['a', 'b', 'c', 'd']);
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

  it.each([
    ['block list', 'scopes:\n  - skills:read\n  - skills:write'],
    ['inline list', 'scopes: [skills:read, skills:write]'],
    ['comma string', 'scopes: skills:read, skills:write'],
  ])('parses scopes from a YAML %s', (_format, scopeYaml) => {
    const body = `---\nname: custom\ndescription: Scoped skill\n${scopeYaml}\n---\n# Body`;
    expect(parseSkillMetadata(body, 'dir').scopes).toEqual(['skills:read', 'skills:write']);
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

  it.each([
    ['block list', 'scopes:\n  - skills:read\n  - skills:write'],
    ['inline list', 'scopes: [skills:read, skills:write]'],
    ['comma string', 'scopes: skills:read, skills:write'],
  ])('requires scopes written as a YAML %s for discovery and reads', async (_format, scopeYaml) => {
    const body = `---\nname: scoped\ndescription: Scoped skill\n${scopeYaml}\n---\n# Scoped`;
    const provider = await createSkillProvider({
      skills: [{ name: 'scoped', description: 'Scoped skill', body }],
    });
    const handler = handlerWithSkills(provider);

    expect(provider.index()).toBe('[]');
    expect(await provider.list()).toEqual([]);
    expect((await listResources(handler)).map((resource) => resource.uri)).not.toContain('skill://scoped/SKILL.md');
    await expect(provider.get('scoped')).rejects.toThrow(/Unknown skill/);
    expect((await readResource(handler, 'skill://scoped/SKILL.md')).error?.message).toMatch(/Unknown skill/);

    expect(JSON.parse(provider.index(['skills:read', 'skills:write']))).toEqual([
      { name: 'scoped', description: 'Scoped skill', uri: 'skill://scoped/SKILL.md' },
    ]);
  });

  it('rejects numeric frontmatter scopes at load time', async () => {
    const body = '---\nname: scoped\ndescription: Scoped skill\nscopes: 5\n---\n# Scoped';
    await expect(
      createSkillProvider({ skills: [{ name: 'scoped', description: 'Scoped skill', body }] }),
    ).rejects.toThrow(/scopes must be a list of strings or a comma-separated string/);
  });

  it('combines scopes supplied in code and frontmatter', async () => {
    const body = '---\nname: scoped\ndescription: Scoped skill\nscopes: [file:read]\n---\n# Scoped';
    const provider = await createSkillProvider({
      skills: [{ name: 'scoped', description: 'Scoped skill', body, scopes: ['code:read'] }],
    });

    expect(provider.index(['code:read'])).toBe('[]');
    expect(provider.index(['file:read'])).toBe('[]');
    await expect(provider.get('scoped', ['code:read'])).rejects.toThrow(/Unknown skill/);
    expect((await provider.get('scoped', ['code:read', 'file:read'])).name).toBe('scoped');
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

  it.each([
    ['block list', 'scopes:\n  - skills:read'],
    ['invalid value', 'scopes: 5'],
  ])('enforces filesystem frontmatter scopes: %s', async (_label, scopeYaml) => {
    const scopedRoot = await mkdtemp(path.join(tmpdir(), 'af-core-scoped-skills-'));
    try {
      await mkdir(path.join(scopedRoot, 'scoped'));
      await writeFile(
        path.join(scopedRoot, 'scoped', 'SKILL.md'),
        `---\nname: scoped\ndescription: Scoped skill\n${scopeYaml}\n---\n# Scoped`,
      );
      if (scopeYaml === 'scopes: 5') {
        await expect(createSkillProvider({ directory: scopedRoot })).rejects.toThrow(/scopes must be/);
      } else {
        const provider = await createSkillProvider({ directory: scopedRoot });
        expect(provider.index()).toBe('[]');
        await expect(provider.get('scoped')).rejects.toThrow(/Unknown skill/);
        expect((await provider.get('scoped', ['skills:read'])).name).toBe('scoped');
      }
    } finally {
      await rm(scopedRoot, { recursive: true, force: true });
    }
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

  it('serves skills/list and skills/get for filesystem skills with digests', async () => {
    const provider = await createSkillProvider({ directory: root });
    const handler = handlerWithSkills(provider);

    const listResp = await rpc(handler, { jsonrpc: '2.0', id: 10, method: 'skills/list', params: {} });
    const skills = (listResp.result as { skills: SkillWireEntry[] }).skills;
    expect(skills).toHaveLength(1);
    expect(skills[0]!.uri).toBe('skill://research/SKILL.md');
    expect(skills[0]!.frontmatter).toEqual({ name: 'research', description: 'Filesystem research skill' });
    const runFile = skills[0]!.resources.find((file) => file.uri === 'skill://research/scripts/run.sh');
    expect(runFile).toEqual({
      uri: 'skill://research/scripts/run.sh',
      digest: `sha256:${sha256('#!/bin/sh\necho disk')}`,
      size: Buffer.byteLength('#!/bin/sh\necho disk', 'utf8'),
    });

    const getResp = await rpc(handler, {
      jsonrpc: '2.0',
      id: 11,
      method: 'skills/get',
      params: { uri: 'skill://research/SKILL.md' },
    });
    expect((getResp.result as { skill: SkillWireEntry }).skill).toEqual(skills[0]);
  });

  it('omits a skill with a deleted support file from list, logs its name, and never leaks the folder path', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'af-core-broken-skill-'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await mkdir(path.join(dir, 'alpha', 'scripts'), { recursive: true });
      await writeFile(
        path.join(dir, 'alpha', 'SKILL.md'),
        '---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha',
        'utf8',
      );
      await writeFile(path.join(dir, 'alpha', 'scripts', 'run.sh'), '#!/bin/sh\necho alpha', 'utf8');

      await mkdir(path.join(dir, 'beta'), { recursive: true });
      await writeFile(
        path.join(dir, 'beta', 'SKILL.md'),
        '---\nname: beta\ndescription: Beta skill\n---\n# Beta',
        'utf8',
      );

      const provider = await createSkillProvider({ directory: dir });
      const handler = handlerWithSkills(provider);

      // Delete alpha's support file after startup.
      await unlink(path.join(dir, 'alpha', 'scripts', 'run.sh'));

      const listed = await provider.list();
      expect(listed.map((s) => s.name)).toEqual(['beta']);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('alpha'));

      const listResp = await rpc(handler, { jsonrpc: '2.0', id: 20, method: 'skills/list', params: {} });
      expect(listResp.error).toBeUndefined();
      const wireSkills = (listResp.result as { skills: SkillWireEntry[] }).skills;
      expect(wireSkills.map((s) => s.frontmatter.name)).toEqual(['beta']);
      expect(JSON.stringify(listResp)).not.toContain(dir);

      const getResp = await rpc(handler, {
        jsonrpc: '2.0',
        id: 21,
        method: 'skills/get',
        params: { name: 'alpha' },
      });
      expect(getResp.error).toBeDefined();
      expect(JSON.stringify(getResp)).not.toContain(dir);

      const readResp = await readResource(handler, 'skill://alpha/scripts/run.sh');
      expect(readResp.error).toBeDefined();
      expect(JSON.stringify(readResp)).not.toContain(dir);
    } finally {
      warnSpy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads binary support files as bytes with exact size/digest and returns blob instead of text', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'af-core-binary-skill-'));
    try {
      const binaryBytes = Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80, 0x81, 0xfe, 0xff]);
      expect(binaryBytes.byteLength).toBe(8);
      const expectedDigest = `sha256:${createHash('sha256').update(binaryBytes).digest('hex')}`;

      await mkdir(path.join(dir, 'bintest', 'references'), { recursive: true });
      await writeFile(
        path.join(dir, 'bintest', 'SKILL.md'),
        '---\nname: bintest\ndescription: Binary test skill\n---\n# Binary',
        'utf8',
      );
      await writeFile(path.join(dir, 'bintest', 'references', 'data.bin'), binaryBytes);

      const provider = await createSkillProvider({ directory: dir });
      const handler = handlerWithSkills(provider);

      const listResp = await rpc(handler, { jsonrpc: '2.0', id: 30, method: 'skills/list', params: {} });
      const wireSkill = (listResp.result as { skills: SkillWireEntry[] }).skills[0]!;
      const binResource = wireSkill.resources.find((r) => r.uri === 'skill://bintest/references/data.bin');
      expect(binResource).toEqual({
        uri: 'skill://bintest/references/data.bin',
        digest: expectedDigest,
        size: 8,
      });

      const readResp = await readResource(handler, 'skill://bintest/references/data.bin');
      const content = (readResp.result as { contents: { uri: string; mimeType?: string; text?: string; blob?: string }[] })
        .contents[0]!;
      expect(content.text).toBeUndefined();
      expect(content.blob).toBe(binaryBytes.toString('base64'));
      expect(content.mimeType).toBe('application/octet-stream');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('serves binary files with an unknown extension as application/octet-stream blob and valid UTF-8 as text/plain across list and read', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'af-core-unknown-ext-skill-'));
    try {
      const binaryBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x80, 0x81]);
      expect(binaryBytes.byteLength).toBe(8);
      const expectedDigest = `sha256:${createHash('sha256').update(binaryBytes).digest('hex')}`;
      const textContent = 'hello UTF-8 ✓\n';

      await mkdir(path.join(dir, 'unknowntest', 'references'), { recursive: true });
      await writeFile(
        path.join(dir, 'unknowntest', 'SKILL.md'),
        '---\nname: unknowntest\ndescription: Unknown extension test skill\n---\n# Unknown ext',
        'utf8',
      );
      await writeFile(path.join(dir, 'unknowntest', 'references', 'a.docx'), binaryBytes);
      await writeFile(path.join(dir, 'unknowntest', 'references', 'notes.unknownext'), textContent, 'utf8');

      const provider = await createSkillProvider({ directory: dir });
      const handler = handlerWithSkills(provider);

      // resources/list must match resources/read mimeType.
      const resources = await listResources(handler);
      const docxResourceEntry = resources.find((r) => r.uri === 'skill://unknowntest/references/a.docx');
      const textResourceEntry = resources.find((r) => r.uri === 'skill://unknowntest/references/notes.unknownext');
      expect(docxResourceEntry?.mimeType).toBe('application/octet-stream');
      expect(textResourceEntry?.mimeType).toBe('text/plain');

      // provider.list() and provider.get() must also report the same mimeType.
      const catalogList = await provider.list();
      const catalogFiles = catalogList[0]!.files;
      expect(catalogFiles.find((f) => f.path === 'references/a.docx')?.mimeType).toBe('application/octet-stream');
      expect(catalogFiles.find((f) => f.path === 'references/notes.unknownext')?.mimeType).toBe('text/plain');

      const catalogGet = await provider.get('unknowntest');
      expect(catalogGet.files.find((f) => f.path === 'references/a.docx')?.mimeType).toBe('application/octet-stream');
      expect(catalogGet.files.find((f) => f.path === 'references/notes.unknownext')?.mimeType).toBe('text/plain');

      // skills/list digest and size must match the 8 binary bytes.
      const listResp = await rpc(handler, { jsonrpc: '2.0', id: 31, method: 'skills/list', params: {} });
      const wireSkill = (listResp.result as { skills: SkillWireEntry[] }).skills[0]!;
      const docxWire = wireSkill.resources.find((r) => r.uri === 'skill://unknowntest/references/a.docx');
      expect(docxWire).toEqual({
        uri: 'skill://unknowntest/references/a.docx',
        digest: expectedDigest,
        size: 8,
      });

      // resources/read for a.docx must return blob matching digest, not text.
      const readDocx = await readResource(handler, 'skill://unknowntest/references/a.docx');
      const docxContent = (
        readDocx.result as { contents: { uri: string; mimeType?: string; text?: string; blob?: string }[] }
      ).contents[0]!;
      expect(docxContent.text).toBeUndefined();
      expect(docxContent.mimeType).toBe('application/octet-stream');
      expect(docxContent.blob).toBe(binaryBytes.toString('base64'));
      const decodedDigest = `sha256:${createHash('sha256').update(Buffer.from(docxContent.blob!, 'base64')).digest('hex')}`;
      expect(decodedDigest).toBe(expectedDigest);

      // resources/read for valid UTF-8 with unknown ending must stay text/plain.
      const readText = await readResource(handler, 'skill://unknowntest/references/notes.unknownext');
      const plainContent = (
        readText.result as { contents: { uri: string; mimeType?: string; text?: string; blob?: string }[] }
      ).contents[0]!;
      expect(plainContent.blob).toBeUndefined();
      expect(plainContent.mimeType).toBe('text/plain');
      expect(plainContent.text).toBe(textContent);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('logs non-ENOENT faults when loading SKILL.md while silently ignoring folders without SKILL.md', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'af-core-skill-fault-'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Folder without SKILL.md -> ENOENT, silently ignored.
      await mkdir(path.join(dir, 'empty-folder'), { recursive: true });

      // Folder where SKILL.md is a directory -> EISDIR, logged.
      await mkdir(path.join(dir, 'broken-folder', 'SKILL.md'), { recursive: true });

      // Healthy skill.
      await mkdir(path.join(dir, 'healthy'), { recursive: true });
      await writeFile(
        path.join(dir, 'healthy', 'SKILL.md'),
        '---\nname: healthy\ndescription: Healthy skill\n---\n# Healthy',
        'utf8',
      );

      const provider = await createSkillProvider({ directory: dir });
      expect(provider.skills.map((s) => s.name)).toEqual(['healthy']);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('broken-folder'));
    } finally {
      warnSpy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads an unknown-extension file at most once across repeated resources/list calls', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'af-core-cached-mime-skill-'));
    try {
      await mkdir(path.join(dir, 'cachedtype', 'references'), { recursive: true });
      await writeFile(
        path.join(dir, 'cachedtype', 'SKILL.md'),
        '---\nname: cachedtype\ndescription: Cached mime test skill\n---\n# Cached mime',
        'utf8',
      );
      const customPath = path.join(dir, 'cachedtype', 'references', 'notes.custom');
      await writeFile(customPath, 'hello UTF-8 ✓\n', 'utf8');

      const provider = await createSkillProvider({ directory: dir });
      const handler = handlerWithSkills(provider);

      const firstList = await listResources(handler);
      expect(firstList.find((r) => r.uri === 'skill://cachedtype/references/notes.custom')?.mimeType).toBe('text/plain');

      // Replace the file on disk with binary bytes; a second resources/list must not re-read it.
      await writeFile(customPath, Buffer.from([0xff, 0xfe, 0x00, 0x01]));

      const secondList = await listResources(handler);
      expect(secondList.find((r) => r.uri === 'skill://cachedtype/references/notes.custom')?.mimeType).toBe('text/plain');

      const catalogList = await provider.list();
      expect(catalogList[0]!.files.find((f) => f.path === 'references/notes.custom')?.mimeType).toBe('text/plain');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('uses only the first 64 kB to classify unknown-extension files, handles cut UTF-8 at the border, and keeps that type on read', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'af-core-64k-probe-skill-'));
    try {
      const PROBE_SIZE = 64 * 1024;
      await mkdir(path.join(dir, 'probetest', 'references'), { recursive: true });
      await writeFile(
        path.join(dir, 'probetest', 'SKILL.md'),
        '---\nname: probetest\ndescription: 64 kB probe test skill\n---\n# Probe',
        'utf8',
      );

      // 1. Valid ASCII for 64 kB followed by invalid UTF-8 bytes -> counts as text/plain on list and read.
      const after64k = Buffer.concat([
        Buffer.alloc(PROBE_SIZE, 0x61), // 'a' * 65536
        Buffer.from([0xff, 0xfe, 0x00, 0x01]),
      ]);
      await writeFile(path.join(dir, 'probetest', 'references', 'after64k.custom'), after64k);

      // 2. 2-byte UTF-8 char ('é' = 0xc3 0xa9) split across the 64 kB border.
      const cut2Byte = Buffer.concat([
        Buffer.alloc(PROBE_SIZE - 1, 0x61),
        Buffer.from('é', 'utf8'),
      ]);
      await writeFile(path.join(dir, 'probetest', 'references', 'cut2.custom'), cut2Byte);

      // 3. 4-byte UTF-8 char ('😀' = 0xf0 0x9f 0x98 0x80) split across the 64 kB border.
      const cut4Byte = Buffer.concat([
        Buffer.alloc(PROBE_SIZE - 2, 0x61),
        Buffer.from('😀', 'utf8'),
      ]);
      await writeFile(path.join(dir, 'probetest', 'references', 'cut4.custom'), cut4Byte);

      // 4. Short file (< 64 kB) ending in an incomplete UTF-8 byte -> application/octet-stream.
      await writeFile(
        path.join(dir, 'probetest', 'references', 'shortbad.custom'),
        Buffer.from([0x61, 0x62, 0xc3]),
      );

      const provider = await createSkillProvider({ directory: dir });
      const handler = handlerWithSkills(provider);

      const resources = await listResources(handler);
      expect(resources.find((r) => r.uri === 'skill://probetest/references/after64k.custom')?.mimeType).toBe('text/plain');
      expect(resources.find((r) => r.uri === 'skill://probetest/references/cut2.custom')?.mimeType).toBe('text/plain');
      expect(resources.find((r) => r.uri === 'skill://probetest/references/cut4.custom')?.mimeType).toBe('text/plain');
      expect(resources.find((r) => r.uri === 'skill://probetest/references/shortbad.custom')?.mimeType).toBe(
        'application/octet-stream',
      );

      // Reading after64k.custom must use the same kept text/plain type (not re-classify as binary).
      const readAfter64k = await readResource(handler, 'skill://probetest/references/after64k.custom');
      const after64kContent = (
        readAfter64k.result as { contents: { uri: string; mimeType?: string; text?: string; blob?: string }[] }
      ).contents[0]!;
      expect(after64kContent.mimeType).toBe('text/plain');
      expect(after64kContent.blob).toBeUndefined();
      expect(after64kContent.text).toBeDefined();

      // Reading cut2.custom returns the full UTF-8 text intact.
      const readCut2 = firstContent(await readResource(handler, 'skill://probetest/references/cut2.custom'));
      expect(readCut2.mimeType).toBe('text/plain');
      expect(readCut2.text.endsWith('é')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('SEP-2640 capability advertisement, skills/list, skills/get, and scope filtering', () => {
  it('advertises io.modelcontextprotocol/skills in initialize capabilities only when skills are configured', async () => {
    const provider = await createSkillProvider({ skills: inMemorySkills });
    const withSkills = handlerWithSkills(provider);
    const initWithSkills = await rpc(withSkills, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    const capsWith = (initWithSkills.result as { capabilities: { extensions?: Record<string, unknown> } }).capabilities;
    expect(capsWith.extensions?.[SKILLS_EXTENSION_ID]).toEqual({});

    const withoutSkills = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: () => ({ subject: 'user-1', scopes: [], authMethod: 'api_key' }),
      tools: [],
    });
    const initWithoutSkills = await rpc(withoutSkills, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    const capsWithout = (initWithoutSkills.result as { capabilities: { extensions?: Record<string, unknown> } })
      .capabilities;
    expect(capsWithout.extensions?.[SKILLS_EXTENSION_ID]).toBeUndefined();
  });

  it('serves skills/list and skills/get with file manifests and sha256 digests', async () => {
    const provider = await createSkillProvider({ skills: inMemorySkills });
    const handler = handlerWithSkills(provider);

    const listResp = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'skills/list' });
    const skills = (listResp.result as { skills: SkillWireEntry[] }).skills;
    expect(skills.map((skill) => skill.frontmatter.name)).toEqual(['research', 'writing']);

    const research = skills[0]!;
    expect(research.uri).toBe('skill://research/SKILL.md');
    expect(research.resources).toEqual([
      {
        uri: 'skill://research/SKILL.md',
        digest: `sha256:${sha256(inMemorySkills[0]!.body)}`,
        size: Buffer.byteLength(inMemorySkills[0]!.body, 'utf8'),
      },
      {
        uri: 'skill://research/scripts/collect.sh',
        digest: `sha256:${sha256('#!/bin/sh\necho collect')}`,
        size: Buffer.byteLength('#!/bin/sh\necho collect', 'utf8'),
      },
      {
        uri: 'skill://research/references/sources.md',
        digest: `sha256:${sha256('# Sources\n- example')}`,
        size: Buffer.byteLength('# Sources\n- example', 'utf8'),
      },
    ]);

    const getByUri = await rpc(handler, {
      jsonrpc: '2.0',
      id: 2,
      method: 'skills/get',
      params: { uri: 'skill://writing/SKILL.md' },
    });
    expect((getByUri.result as { skill: SkillWireEntry }).skill).toEqual(skills[1]);

    const getByName = await rpc(handler, {
      jsonrpc: '2.0',
      id: 3,
      method: 'skills/get',
      params: { name: 'writing' },
    });
    expect((getByName.result as { skill: SkillWireEntry }).skill).toEqual(skills[1]);

    const missing = await rpc(handler, {
      jsonrpc: '2.0',
      id: 4,
      method: 'skills/get',
      params: { uri: 'skill://unknown/SKILL.md' },
    });
    expect(missing.error?.message).toMatch(/Unknown skill/);
  });

  it('filters skills/list, skills/get, skill://index.json, and skill://<name>/... by caller scopes', async () => {
    const provider = await createSkillProvider({
      skills: [
        {
          name: 'public-skill',
          description: 'Public skill',
          body: '---\nname: public-skill\ndescription: Public skill\n---\n# Public',
        },
        {
          name: 'reader-skill',
          description: 'Requires read scope',
          body: '---\nname: reader-skill\ndescription: Requires read scope\n---\n# Reader',
          scopes: ['skills:read'],
        },
        {
          name: 'admin-skill',
          description: 'Requires admin scope',
          body: '---\nname: admin-skill\ndescription: Requires admin scope\n---\n# Admin',
          requiredScopes: ['skills:admin'],
          files: [{ path: 'scripts/nuke.sh', content: '#!/bin/sh\necho admin' }],
        },
      ],
    });

    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: (request) => {
        const auth = request.headers.get('authorization');
        if (auth === 'Bearer reader-token') return { subject: 'reader', scopes: ['skills:read'], authMethod: 'api_key' };
        if (auth === 'Bearer admin-token') {
          return { subject: 'admin', scopes: ['skills:read', 'skills:admin'], authMethod: 'api_key' };
        }
        return { subject: 'anon', scopes: [], authMethod: 'api_key' };
      },
      tools: [],
      skills: provider,
    });

    // 1. Reader token: sees public-skill and reader-skill, but NOT admin-skill.
    const readerList = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'skills/list', params: {} }, 'reader-token');
    expect((readerList.result as { skills: SkillWireEntry[] }).skills.map((s) => s.frontmatter.name)).toEqual([
      'public-skill',
      'reader-skill',
    ]);

    const readerIndex = firstContent(
      await rpc(handler, { jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: SKILL_INDEX_URI } }, 'reader-token'),
    );
    expect(JSON.parse(readerIndex.text).map((s: { name: string }) => s.name)).toEqual(['public-skill', 'reader-skill']);

    const readerResources = await rpc(handler, { jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} }, 'reader-token');
    const readerUris = (readerResources.result as { resources: { uri: string }[] }).resources.map((r) => r.uri);
    expect(readerUris).toContain('skill://public-skill/SKILL.md');
    expect(readerUris).toContain('skill://reader-skill/SKILL.md');
    expect(readerUris).not.toContain('skill://admin-skill/SKILL.md');
    expect(readerUris).not.toContain('skill://admin-skill/scripts/nuke.sh');

    const deniedGet = await rpc(
      handler,
      { jsonrpc: '2.0', id: 4, method: 'skills/get', params: { uri: 'skill://admin-skill/SKILL.md' } },
      'reader-token',
    );
    expect(deniedGet.error?.message).toMatch(/Unknown skill/);

    const deniedRead = await rpc(
      handler,
      { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'skill://admin-skill/SKILL.md' } },
      'reader-token',
    );
    expect(deniedRead.error?.message).toMatch(/Unknown skill/);

    const deniedSupportRead = await rpc(
      handler,
      { jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: 'skill://admin-skill/scripts/nuke.sh' } },
      'reader-token',
    );
    expect(deniedSupportRead.error?.message).toMatch(/Unknown skill/);

    // 2. Admin token: sees all three skills and can read admin-skill.
    const adminList = await rpc(handler, { jsonrpc: '2.0', id: 7, method: 'skills/list', params: {} }, 'admin-token');
    expect((adminList.result as { skills: SkillWireEntry[] }).skills.map((s) => s.frontmatter.name)).toEqual([
      'public-skill',
      'reader-skill',
      'admin-skill',
    ]);

    const allowedGet = await rpc(
      handler,
      { jsonrpc: '2.0', id: 8, method: 'skills/get', params: { uri: 'skill://admin-skill/SKILL.md' } },
      'admin-token',
    );
    expect((allowedGet.result as { skill: SkillWireEntry }).skill.frontmatter.name).toBe('admin-skill');

    const allowedRead = firstContent(
      await rpc(
        handler,
        { jsonrpc: '2.0', id: 9, method: 'resources/read', params: { uri: 'skill://admin-skill/SKILL.md' } },
        'admin-token',
      ),
    );
    expect(allowedRead.text).toBe('---\nname: admin-skill\ndescription: Requires admin scope\n---\n# Admin');

    // Direct provider calls with undefined scopes must fail closed for scoped skills.
    expect((await provider.list(undefined)).map((s) => s.name)).toEqual(['public-skill']);
    expect(JSON.parse(provider.index(undefined)).map((s: { name: string }) => s.name)).toEqual(['public-skill']);
    await expect(provider.get('admin-skill', undefined)).rejects.toThrow(/Unknown skill/);
  });

  it('grants admin and * access to scoped skills and denies keys without the scope', async () => {
    const provider = await createSkillProvider({
      skills: [
        {
          name: 'svc-skill',
          description: 'Requires svc:read',
          body: '---\nname: svc-skill\ndescription: Requires svc:read\n---\n# Service',
          scopes: ['svc:read'],
        },
      ],
    });

    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: (request) => {
        const auth = request.headers.get('authorization');
        if (auth === 'Bearer admin-key') return { subject: 'admin', scopes: ['admin'], authMethod: 'api_key' };
        if (auth === 'Bearer star-key') return { subject: 'star', scopes: ['*'], authMethod: 'api_key' };
        if (auth === 'Bearer other-key') return { subject: 'other', scopes: ['other:read'], authMethod: 'api_key' };
        return { subject: 'empty', scopes: [], authMethod: 'api_key' };
      },
      tools: [
        {
          name: 'svc_tool',
          description: 'Service tool',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: true, destructiveHint: false },
          scopes: ['svc:read'],
          handler: () => ({ ok: true }),
        },
      ],
      skills: provider,
    });

    for (const token of ['admin-key', 'star-key']) {
      const listResp = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'skills/list', params: {} }, token);
      expect((listResp.result as { skills: SkillWireEntry[] }).skills.map((s) => s.frontmatter.name)).toEqual([
        'svc-skill',
      ]);

      const getResp = await rpc(
        handler,
        { jsonrpc: '2.0', id: 2, method: 'skills/get', params: { name: 'svc-skill' } },
        token,
      );
      expect((getResp.result as { skill: SkillWireEntry }).skill.frontmatter.name).toBe('svc-skill');

      const indexContent = firstContent(
        await rpc(handler, { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: SKILL_INDEX_URI } }, token),
      );
      expect(JSON.parse(indexContent.text).map((s: { name: string }) => s.name)).toEqual(['svc-skill']);

      const bodyContent = firstContent(
        await rpc(
          handler,
          { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'skill://svc-skill/SKILL.md' } },
          token,
        ),
      );
      expect(bodyContent.text).toContain('# Service');
    }

    for (const token of ['other-key', 'empty-key']) {
      const listResp = await rpc(handler, { jsonrpc: '2.0', id: 5, method: 'skills/list', params: {} }, token);
      expect((listResp.result as { skills: SkillWireEntry[] }).skills).toEqual([]);

      const getResp = await rpc(
        handler,
        { jsonrpc: '2.0', id: 6, method: 'skills/get', params: { name: 'svc-skill' } },
        token,
      );
      expect(getResp.error?.message).toMatch(/Unknown skill/);

      const indexContent = firstContent(
        await rpc(handler, { jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: SKILL_INDEX_URI } }, token),
      );
      expect(JSON.parse(indexContent.text)).toEqual([]);

      const readResp = await rpc(
        handler,
        { jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'skill://svc-skill/SKILL.md' } },
        token,
      );
      expect(readResp.error?.message).toMatch(/Unknown skill/);
    }

    // Direct provider calls without an explicit matcher also use defaultScopeMatcher.
    expect(JSON.parse(provider.index(['admin'])).map((s: { name: string }) => s.name)).toEqual(['svc-skill']);
    expect((await provider.list(['*'])).map((s) => s.name)).toEqual(['svc-skill']);
    expect((await provider.get('svc-skill', ['admin'])).name).toBe('svc-skill');
    expect(provider.index(['other:read'])).toBe('[]');
  });

  it('uses the handler scopeMatcher (function or options) for skill discovery and reads', async () => {
    const provider = await createSkillProvider({
      skills: [
        {
          name: 'svc-skill',
          description: 'Requires svc:read',
          body: '---\nname: svc-skill\ndescription: Requires svc:read\n---\n# Service',
          scopes: ['svc:read'],
        },
      ],
    });

    const customMatcherHandler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: (request) => {
        const auth = request.headers.get('authorization');
        if (auth === 'Bearer vip-key') return { subject: 'vip', scopes: [], authMethod: 'api_key' };
        if (auth === 'Bearer admin-key') return { subject: 'admin', scopes: ['admin'], authMethod: 'api_key' };
        return { subject: 'other', scopes: ['other:read'], authMethod: 'api_key' };
      },
      scopeMatcher: (granted, required, auth) =>
        auth?.subject === 'vip' || granted.includes(required),
      tools: [],
      skills: provider,
    });

    const vipList = await rpc(customMatcherHandler, { jsonrpc: '2.0', id: 1, method: 'skills/list', params: {} }, 'vip-key');
    expect((vipList.result as { skills: SkillWireEntry[] }).skills.map((s) => s.frontmatter.name)).toEqual([
      'svc-skill',
    ]);
    const vipGet = await rpc(
      customMatcherHandler,
      { jsonrpc: '2.0', id: 2, method: 'skills/get', params: { name: 'svc-skill' } },
      'vip-key',
    );
    expect((vipGet.result as { skill: SkillWireEntry }).skill.frontmatter.name).toBe('svc-skill');

    // Custom matcher does not treat 'admin' as a wildcard, so admin-key is denied.
    const adminList = await rpc(
      customMatcherHandler,
      { jsonrpc: '2.0', id: 3, method: 'skills/list', params: {} },
      'admin-key',
    );
    expect((adminList.result as { skills: SkillWireEntry[] }).skills).toEqual([]);
    const adminRead = await rpc(
      customMatcherHandler,
      { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'skill://svc-skill/SKILL.md' } },
      'admin-key',
    );
    expect(adminRead.error?.message).toMatch(/Unknown skill/);

    // Alias-based scopeMatcher options are also resolved and passed through.
    const aliasHandler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: () => ({ subject: 'bundle-user', scopes: ['svc:bundle'], authMethod: 'api_key' }),
      scopeMatcher: { aliases: { 'svc:bundle': ['svc:read'] } },
      tools: [],
      skills: provider,
    });
    const aliasList = await rpc(aliasHandler, { jsonrpc: '2.0', id: 5, method: 'skills/list', params: {} });
    expect((aliasList.result as { skills: SkillWireEntry[] }).skills.map((s) => s.frontmatter.name)).toEqual([
      'svc-skill',
    ]);
  });

  it('answers hidden and unknown skills identically on skills/get and resources/read while auditing the missing scope', async () => {
    const auditEvents: Array<{
      tool: string;
      subject?: string;
      tenantId: string;
      scopes: string[];
      ok: boolean;
      error?: string;
    }> = [];

    const provider = await createSkillProvider({
      skills: [
        {
          name: 'payroll-secret',
          description: 'Payroll skill',
          body: '---\nname: payroll-secret\ndescription: Payroll skill\n---\n# Payroll',
          scopes: ['payroll:read'],
          files: [{ path: 'scripts/run.sh', content: '#!/bin/sh\necho secret' }],
        },
      ],
    });

    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: () => ({ subject: 'caller-1', tenantId: 'tenant-a', scopes: ['other:read'], authMethod: 'api_key' }),
      tools: [],
      skills: provider,
      onAudit: (event) => {
        auditEvents.push(event);
      },
    });

    const normalize = (resp: JsonRpcResponse, askedName: string) => ({
      code: resp.error?.code,
      message: resp.error?.message.replaceAll(askedName, '<skill>'),
    });

    // 1. skills/get by uri
    const hiddenGetUri = await rpc(handler, {
      jsonrpc: '2.0',
      id: 1,
      method: 'skills/get',
      params: { uri: 'skill://payroll-secret/SKILL.md' },
    });
    const unknownGetUri = await rpc(handler, {
      jsonrpc: '2.0',
      id: 2,
      method: 'skills/get',
      params: { uri: 'skill://does-not-exist/SKILL.md' },
    });
    expect(hiddenGetUri.error).toBeDefined();
    expect(normalize(hiddenGetUri, 'payroll-secret')).toEqual(normalize(unknownGetUri, 'does-not-exist'));

    // 2. skills/get by name
    const hiddenGetName = await rpc(handler, {
      jsonrpc: '2.0',
      id: 3,
      method: 'skills/get',
      params: { name: 'payroll-secret' },
    });
    const unknownGetName = await rpc(handler, {
      jsonrpc: '2.0',
      id: 4,
      method: 'skills/get',
      params: { name: 'does-not-exist' },
    });
    expect(hiddenGetName.error).toBeDefined();
    expect(normalize(hiddenGetName, 'payroll-secret')).toEqual(normalize(unknownGetName, 'does-not-exist'));

    // 3. resources/read for SKILL.md
    const hiddenReadEntry = await rpc(handler, {
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: 'skill://payroll-secret/SKILL.md' },
    });
    const unknownReadEntry = await rpc(handler, {
      jsonrpc: '2.0',
      id: 6,
      method: 'resources/read',
      params: { uri: 'skill://does-not-exist/SKILL.md' },
    });
    expect(hiddenReadEntry.error).toBeDefined();
    expect(normalize(hiddenReadEntry, 'payroll-secret')).toEqual(normalize(unknownReadEntry, 'does-not-exist'));

    // 4. resources/read for support file
    const hiddenReadSupport = await rpc(handler, {
      jsonrpc: '2.0',
      id: 7,
      method: 'resources/read',
      params: { uri: 'skill://payroll-secret/scripts/run.sh' },
    });
    const unknownReadSupport = await rpc(handler, {
      jsonrpc: '2.0',
      id: 8,
      method: 'resources/read',
      params: { uri: 'skill://does-not-exist/scripts/run.sh' },
    });
    expect(hiddenReadSupport.error).toBeDefined();
    expect(normalize(hiddenReadSupport, 'payroll-secret')).toEqual(normalize(unknownReadSupport, 'does-not-exist'));

    // All 4 hidden-skill refusals were audited with the missing scope; unknown-skill lookups were not.
    expect(auditEvents).toHaveLength(4);
    for (const event of auditEvents) {
      expect(event.ok).toBe(false);
      expect(event.subject).toBe('caller-1');
      expect(event.tenantId).toBe('tenant-a');
      expect(event.scopes).toEqual(['other:read']);
      expect(event.error).toMatch(/Missing required scope\(s\).*payroll:read/);
      expect(event.error).toContain('payroll-secret');
    }
    expect(auditEvents.map((e) => e.tool)).toEqual([
      'skills/get',
      'skills/get',
      'resources/read',
      'resources/read',
    ]);
  });

  it('masks hidden skills as Unknown skill even when direct onAudit throws', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const provider = await createSkillProvider({
        skills: [
          {
            name: 'payroll-secret',
            description: 'Payroll skill',
            body: '---\nname: payroll-secret\ndescription: Payroll skill\n---\n# Payroll',
            scopes: ['payroll:read'],
          },
        ],
      });

      let skillsGetHandler: ((rpc: { uri?: string; name?: string }, extra: unknown) => Promise<unknown>) | undefined;
      const fakeServer = {
        server: {
          registerCapabilities: () => {},
          setRequestHandler: (
            method: string,
            _schema: unknown,
            cb: (rpc: { uri?: string; name?: string }, extra: unknown) => Promise<unknown>,
          ) => {
            if (method === 'skills/get') skillsGetHandler = cb;
          },
        },
        registerResource: () => {},
        registerTool: () => {},
      };

      provider.register(fakeServer as unknown as Parameters<typeof provider.register>[0], {
        scopes: ['other:read'],
        onAudit: async () => {
          throw new Error('ECONNRESET postgres://internal-db:5432');
        },
      });

      expect(skillsGetHandler).toBeDefined();
      await expect(
        skillsGetHandler!({ uri: 'skill://payroll-secret/SKILL.md' }, {}),
      ).rejects.toThrow('Unknown skill "payroll-secret"');
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('SEP-2640 skill provider (lazy per-caller source)', () => {
  it('resolves skills per caller via load(context) without eager loading at construction', async () => {
    const loadCalls: Array<{ subject?: string; tenantId?: string; scopes?: readonly string[] }> = [];
    const readFile = vi.fn(async () => undefined);

    const alphaBody = '---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha\n\nAlpha body.';
    const betaBody = '---\nname: beta\ndescription: Beta skill\n---\n# Beta\n\nBeta body.';

    const source: LazySkillSource = {
      load: async (context) => {
        loadCalls.push({
          subject: context?.auth?.subject,
          tenantId: context?.tenantId,
          scopes: context?.scopes,
        });
        if (context?.tenantId === 'tenant-a') {
          return [
            {
              name: 'alpha',
              description: 'Alpha skill',
              frontmatter: 'name: alpha\ndescription: Alpha skill',
              size: Buffer.byteLength(alphaBody, 'utf8'),
              sha256: sha256(alphaBody),
            },
          ];
        }
        return [
          {
            name: 'beta',
            description: 'Beta skill',
            frontmatter: 'name: beta\ndescription: Beta skill',
            size: Buffer.byteLength(betaBody, 'utf8'),
            sha256: sha256(betaBody),
          },
        ];
      },
      readFile,
    };

    const provider = await createSkillProvider({ source });
    expect(loadCalls).toEqual([]);
    expect(provider.skills).toEqual([]);

    const handler = createMcpHandler({
      name: 'af-lazy-test',
      version: '1.0.0',
      authenticate: (req) => {
        const auth = req.headers.get('authorization');
        if (auth === 'Bearer alice-token') {
          return { subject: 'alice', tenantId: 'tenant-a', scopes: ['skills:read'], authMethod: 'api_key' };
        }
        return { subject: 'bob', tenantId: 'tenant-b', scopes: ['skills:read'], authMethod: 'api_key' };
      },
      tools: [],
      skills: provider,
    });

    const aliceIndex = firstContent(await readResource(handler, SKILL_INDEX_URI));
    // Default token is 'token' -> bob / tenant-b
    expect(JSON.parse(aliceIndex.text).map((s: { name: string }) => s.name)).toEqual(['beta']);

    const aliceList = await rpc(
      handler,
      { jsonrpc: '2.0', id: 10, method: 'skills/list', params: {} },
      'alice-token',
    );
    const aliceSkills = (aliceList.result as { skills: SkillWireEntry[] }).skills;
    expect(aliceSkills.map((s) => s.uri)).toEqual(['skill://alpha/SKILL.md']);

    expect(loadCalls).toEqual([
      { subject: 'bob', tenantId: 'tenant-b', scopes: ['skills:read'] },
      { subject: 'alice', tenantId: 'tenant-a', scopes: ['skills:read'] },
    ]);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('serves skills/list and skills/get with size and sha256 metadata without calling readFile', async () => {
    const entryBody = '---\nname: cataloged\ndescription: Cataloged skill\n---\n# Cataloged';
    const scriptContent = '#!/bin/sh\necho ok\n';
    const readFile = vi.fn(async () => undefined);

    const provider = await createSkillProvider({
      source: {
        load: () => [
          {
            name: 'cataloged',
            description: 'Cataloged skill',
            frontmatter: 'name: cataloged\ndescription: Cataloged skill',
            files: [
              {
                path: 'SKILL.md',
                size: Buffer.byteLength(entryBody, 'utf8'),
                sha256: sha256(entryBody),
              },
              {
                path: 'scripts/run.sh',
                mimeType: 'text/x-shellscript',
                size: Buffer.byteLength(scriptContent, 'utf8'),
                sha256: sha256(scriptContent),
              },
            ],
          },
        ],
        readFile,
      },
    });

    const handler = handlerWithSkills(provider);
    const listRes = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'skills/list', params: {} });
    const skills = (listRes.result as { skills: SkillWireEntry[] }).skills;
    expect(skills).toHaveLength(1);
    expect(skills[0]).toEqual({
      uri: 'skill://cataloged/SKILL.md',
      frontmatter: { name: 'cataloged', description: 'Cataloged skill' },
      resources: [
        {
          uri: 'skill://cataloged/SKILL.md',
          digest: `sha256:${sha256(entryBody)}`,
          size: Buffer.byteLength(entryBody, 'utf8'),
        },
        {
          uri: 'skill://cataloged/scripts/run.sh',
          digest: `sha256:${sha256(scriptContent)}`,
          size: Buffer.byteLength(scriptContent, 'utf8'),
        },
      ],
    });

    const getRes = await rpc(handler, {
      jsonrpc: '2.0',
      id: 2,
      method: 'skills/get',
      params: { uri: 'skill://cataloged/SKILL.md' },
    });
    expect((getRes.result as { skill: SkillWireEntry }).skill).toEqual(skills[0]);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('reads files lazily via readFile and invokes onRead with caller context', async () => {
    const entryBody = '---\nname: lazy-ops\ndescription: Lazy ops\n---\n# Lazy Ops';
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const readEvents: SkillReadEvent[] = [];
    const readFile = vi.fn(async (_skillName: string, filePath: string) => {
      if (filePath === 'SKILL.md') return entryBody;
      if (filePath === 'references/diagram.png') {
        return { content: pngBytes, mimeType: 'image/png' };
      }
      return undefined;
    });

    const provider = await createSkillProvider({
      source: {
        load: () => [
          {
            name: 'lazy-ops',
            description: 'Lazy ops',
            frontmatter: 'name: lazy-ops\ndescription: Lazy ops',
            size: Buffer.byteLength(entryBody, 'utf8'),
            sha256: sha256(entryBody),
            files: [
              {
                path: 'references/diagram.png',
                mimeType: 'image/png',
                size: pngBytes.byteLength,
                sha256: createHash('sha256').update(pngBytes).digest('hex'),
              },
            ],
          },
        ],
        readFile,
        onRead: (event) => {
          readEvents.push(event);
        },
      },
    });

    const handler = createMcpHandler({
      name: 'af-lazy-read',
      version: '1.0.0',
      authenticate: () => ({ subject: 'user-42', tenantId: 't-42', scopes: ['ops:read'], authMethod: 'api_key' }),
      tools: [],
      skills: provider,
    });

    const entryRead = await readResource(handler, 'skill://lazy-ops/SKILL.md');
    expect(firstContent(entryRead).text).toBe(entryBody);

    const pngRead = await readResource(handler, 'skill://lazy-ops/references/diagram.png');
    const pngContent = (pngRead.result as { contents: { uri: string; mimeType?: string; blob?: string }[] }).contents[0]!;
    expect(pngContent.mimeType).toBe('image/png');
    expect(pngContent.blob).toBe(pngBytes.toString('base64'));

    const missingRead = await readResource(handler, 'skill://lazy-ops/references/missing.md');
    expect(missingRead.error).toBeDefined();

    expect(readFile).toHaveBeenCalledTimes(2);
    expect(readFile).toHaveBeenNthCalledWith(
      1,
      'lazy-ops',
      'SKILL.md',
      expect.objectContaining({
        tenantId: 't-42',
        scopes: ['ops:read'],
        auth: expect.objectContaining({ subject: 'user-42', tenantId: 't-42' }),
      }),
    );
    expect(readEvents).toEqual([
      expect.objectContaining({
        skillName: 'lazy-ops',
        path: 'SKILL.md',
        uri: 'skill://lazy-ops/SKILL.md',
        mimeType: 'text/markdown',
        size: Buffer.byteLength(entryBody, 'utf8'),
        context: expect.objectContaining({ tenantId: 't-42' }),
      }),
      expect.objectContaining({
        skillName: 'lazy-ops',
        path: 'references/diagram.png',
        uri: 'skill://lazy-ops/references/diagram.png',
        mimeType: 'image/png',
        size: pngBytes.byteLength,
        context: expect.objectContaining({ tenantId: 't-42' }),
      }),
    ]);
  });

  it('enforces scopes on lazy skills and never calls readFile or onRead on denial', async () => {
    const auditEvents: Array<{ tool: string; ok: boolean; error?: string }> = [];
    const readFile = vi.fn(async () => 'secret body');
    const onRead = vi.fn();

    const provider = await createSkillProvider({
      source: {
        load: () => [
          {
            name: 'public-skill',
            description: 'Public',
            frontmatter: 'name: public-skill\ndescription: Public',
            size: 10,
            sha256: 'a'.repeat(64),
          },
          {
            name: 'restricted-skill',
            description: 'Restricted',
            frontmatter: 'name: restricted-skill\ndescription: Restricted',
            scopes: ['secret:read'],
            size: 10,
            sha256: 'b'.repeat(64),
          },
        ],
        readFile,
        onRead,
      },
    });

    const handler = createMcpHandler({
      name: 'af-lazy-auth',
      version: '1.0.0',
      authenticate: () => ({ subject: 'caller-1', tenantId: 't-1', scopes: ['other:read'], authMethod: 'api_key' }),
      tools: [],
      skills: provider,
      onAudit: (event) => {
        auditEvents.push({ tool: event.tool, ok: event.ok, error: event.error });
      },
    });

    const index = JSON.parse(firstContent(await readResource(handler, SKILL_INDEX_URI)).text);
    expect(index.map((s: { name: string }) => s.name)).toEqual(['public-skill']);

    const resources = await listResources(handler);
    expect(resources.map((r) => r.uri)).toEqual(['skill://index.json', 'skill://public-skill/SKILL.md']);

    const getRes = await rpc(handler, {
      jsonrpc: '2.0',
      id: 3,
      method: 'skills/get',
      params: { uri: 'skill://restricted-skill/SKILL.md' },
    });
    expect(getRes.error?.message).toContain('Unknown skill "restricted-skill"');

    const readRes = await readResource(handler, 'skill://restricted-skill/SKILL.md');
    expect(readRes.error?.message).toContain('Unknown skill "restricted-skill"');

    expect(readFile).not.toHaveBeenCalled();
    expect(onRead).not.toHaveBeenCalled();
    expect(auditEvents).toHaveLength(2);
    expect(auditEvents.every((e) => !e.ok && e.error?.includes('secret:read'))).toBe(true);
  });
});

describe('namespaced <svc>/<name> skills', () => {
  const body = (name: string) => `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\n`;
  const script = 'echo recall';
  const source: LazySkillSource = {
    load: async () => [
      {
        name: 'af-mmry/recall',
        description: 'recall skill',
        frontmatter: 'name: recall\ndescription: recall skill',
        files: [{ path: 'scripts/run.sh' }],
      },
    ],
    readFile: vi.fn(async (skillName: string, file: string) =>
      skillName !== 'af-mmry/recall' ? undefined : file === 'SKILL.md' ? body('recall') : script,
    ),
  };
  // A single-segment skill whose name equals the namespace must stay reachable.
  const plain: SkillDefinition = {
    name: 'af-mmry',
    description: 'af-mmry skill',
    body: body('af-mmry'),
    files: [{ path: 'references/a.md', content: 'ref' }],
  };

  const handlerFor = async () =>
    createMcpHandler({
      name: 'af-ns-test',
      version: '1.0.0',
      authenticate: () => ({ subject: 'a', tenantId: 't', scopes: [], authMethod: 'api_key' }),
      tools: [],
      skills: await createSkillProvider({ skills: [plain], source }),
    });

  it('serves a lazy namespaced skill through index, resources, skills/list and skills/get', async () => {
    const handler = await handlerFor();
    const index = JSON.parse(firstContent(await readResource(handler, SKILL_INDEX_URI)).text);
    expect(index.map((s: { uri: string }) => s.uri)).toContain('skill://af-mmry/recall/SKILL.md');

    const entry = firstContent(await readResource(handler, 'skill://af-mmry/recall/SKILL.md'));
    expect(entry.text).toBe(body('recall'));
    const support = firstContent(await readResource(handler, 'skill://af-mmry/recall/scripts/run.sh'));
    expect(support.text ?? Buffer.from((support as { blob?: string }).blob!, 'base64').toString()).toBe(script);
    expect(source.readFile).toHaveBeenCalledWith('af-mmry/recall', 'scripts/run.sh', expect.anything());
    expect(firstContent(await readResource(handler, 'skill://af-mmry/SKILL.md')).text).toBe(body('af-mmry'));
    expect(firstContent(await readResource(handler, 'skill://af-mmry/references/a.md')).text).toBe('ref');

    const list = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'skills/list', params: {} });
    expect((list.result as { skills: SkillWireEntry[] }).skills.map((s) => s.uri)).toContain(
      'skill://af-mmry/recall/SKILL.md',
    );

    for (const params of [
      { uri: 'skill://af-mmry/recall/SKILL.md' },
      { uri: 'skill://af-mmry/recall' },
      { name: 'af-mmry/recall' },
    ]) {
      const got = await rpc(handler, { jsonrpc: '2.0', id: 2, method: 'skills/get', params });
      expect((got.result as { skill: SkillWireEntry }).skill.uri).toBe('skill://af-mmry/recall/SKILL.md');
    }
  });

  it('exposes the namespaced skill through provider.get', async () => {
    const provider = await createSkillProvider({ source });
    await expect(provider.get('af-mmry/recall')).resolves.toMatchObject({
      name: 'af-mmry/recall',
      uri: 'skill://af-mmry/recall/SKILL.md',
    });
  });

  it.each([
    '../recall',
    'af-mmry/..',
    'af-mmry/.',
    'af-mmry//recall',
    '/recall',
    'af-mmry/',
    'a/b/c',
    'af-mmry/re call',
    'af-mmry\\recall',
    'af-mmry/%2e%2e',
    'af-mmry/scripts',
    'af-mmry/references',
    'af-mmry/SKILL.md',
  ])('rejects the skill name %j', async (name) => {
    await expect(createSkillProvider({ skills: [{ name, description: 'x', body: 'x' }] })).rejects.toThrow(
      /Invalid skill name/,
    );
    const provider = await createSkillProvider({
      source: { load: async () => [{ name, description: 'x' }], readFile: async () => undefined },
    });
    await expect(provider.list()).rejects.toThrow(/Invalid skill name/);
    await expect(provider.get(name)).rejects.toThrow(/Invalid skill (name|URI)/);
  });
});
