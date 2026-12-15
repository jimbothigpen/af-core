/**
 * `SEP-2640` (`io.modelcontextprotocol/skills`) progressive-disclosure provider
 * for `@agent-fabric/core/mcp`.
 *
 * Skills are exposed as `skill://` resources:
 *
 * - `skill://index.json` — compact JSON index of `{ name, description, uri }`
 *   entries so a client can discover skills without loading their bodies.
 * - `skill://<name>/SKILL.md` — the skill body (progressive-disclosure step 2).
 * - `skill://<name>/scripts/<path>` and `skill://<name>/references/<path>` —
 *   optional supporting files.
 *
 * Skills can be supplied in memory or loaded from a directory tree of
 * `<skill>/SKILL.md` (+ optional `scripts/` and `references/`).
 */

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode, McpError, type ReadResourceResult, type Resource } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

export const SKILL_INDEX_URI = 'skill://index.json';
export const SKILL_ENTRY_FILE = 'SKILL.md';
export const SKILL_SUPPORT_DIRS = ['scripts', 'references'] as const;
export const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';

/** A single supporting file attached to a skill (`scripts/...` or `references/...`). */
export interface SkillFile {
  /** POSIX-style relative path, e.g. `scripts/run.sh`. */
  path: string;
  content: string;
  mimeType?: string;
}

/** A skill supplied in memory. */
export interface SkillDefinition {
  name: string;
  description: string;
  /** Contents of `SKILL.md`. */
  body: string;
  files?: SkillFile[];
  /** Scopes the caller must hold to discover or read this skill. */
  scopes?: readonly string[];
  /** Alias for `scopes` (`SEP-2640` / frontmatter compatibility). */
  requiredScopes?: readonly string[];
}

/** Compact index entry returned by `skill://index.json`. */
export interface SkillIndexEntry {
  name: string;
  description: string;
  uri: string;
}

/** File manifest entry returned in `skills/list` and `skills/get` (`SEP-2640`). */
export interface SkillManifestFile {
  path: string;
  uri: string;
  mimeType: string;
  size: number;
  sha256: string;
}

/** Catalog entry returned by `skills/list` and `skills/get` (`SEP-2640`). */
export interface SkillCatalogEntry {
  name: string;
  description: string;
  uri: string;
  frontmatter?: string;
  files: SkillManifestFile[];
}

/** Optional per-request registration context for {@link SkillProvider.register}. */
export interface SkillRegisterContext {
  scopes?: readonly string[];
}

export interface SkillProviderOptions {
  /** In-memory skills. */
  skills?: SkillDefinition[];
  /** Directory of `<skill>/SKILL.md` trees. */
  directory?: string;
}

type SkillSource =
  | { kind: 'memory'; body: string; files: Map<string, SkillFile> }
  | { kind: 'fs'; root: string; files: Set<string> };

interface LoadedSkill {
  name: string;
  description: string;
  uri: string;
  frontmatter?: string;
  scopes: readonly string[];
  source: SkillSource;
}

export interface SkillProvider {
  /** Loaded skills in registration order. */
  readonly skills: readonly SkillIndexEntry[];
  /** Compact JSON index (array of `{ name, description, uri }`). */
  index(scopes?: readonly string[]): string;
  /** Lists authorized skill catalog entries (`SEP-2640` `skills/list`). */
  list(scopes?: readonly string[]): Promise<SkillCatalogEntry[]>;
  /** Gets a single skill catalog entry by `skill://` URI or name (`SEP-2640` `skills/get`). */
  get(uriOrName: string, scopes?: readonly string[]): Promise<SkillCatalogEntry>;
  /** Registers `skill://index.json`, `skill://<name>/...`, `skills/list`, `skills/get`, and the `SEP-2640` capability. */
  register(server: McpServer, context?: SkillRegisterContext): void;
}

const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const MIME_BY_EXTENSION: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.sh': 'text/x-shellscript',
  '.py': 'text/x-python',
  '.sql': 'text/plain',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.css': 'text/css',
};

/** Resolves a MIME type from a file path, defaulting to `text/plain`. */
export function mimeTypeForPath(filePath: string): string {
  return MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? 'text/plain';
}

function skillUri(name: string): string {
  return `skill://${name}/${SKILL_ENTRY_FILE}`;
}

function parseScopeList(raw: string): string[] {
  const trimmed = raw.trim().replace(/^\[|\]$/g, '');
  if (!trimmed) return [];
  return trimmed
    .split(',')
    .map((item) => item.trim().replace(/^["']|["']$/g, ''))
    .filter((item) => item.length > 0);
}

function extractFrontmatter(body: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body);
  return match ? match[1] : undefined;
}

/**
 * Extracts `name` / `description` (and optional `scopes` / `requiredScopes`)
 * from a leading `---` frontmatter block, or falls back to the first
 * non-heading line of the body.
 */
export function parseSkillMetadata(
  body: string,
  fallbackName: string,
): { name: string; description: string; scopes?: string[] } {
  let name = fallbackName;
  let description = '';
  let scopes: string[] | undefined;
  const frontmatter = extractFrontmatter(body);
  if (frontmatter !== undefined) {
    for (const line of frontmatter.split(/\r?\n/)) {
      const match = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line.trim());
      if (!match) continue;
      const key = match[1]!.toLowerCase();
      const rawValue = match[2]!.trim();
      const value = rawValue.replace(/^["']|["']$/g, '');
      if (key === 'name' && value) name = value;
      if (key === 'description' && value) description = value;
      if (key === 'scopes' || key === 'requiredscopes' || key === 'required_scopes') {
        const parsed = parseScopeList(rawValue);
        if (parsed.length > 0) scopes = parsed;
      }
    }
  }
  if (!description) {
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line === '---' || line.startsWith('#')) continue;
      description = line;
      break;
    }
  }
  return scopes ? { name, description, scopes } : { name, description };
}

function assertSkillName(name: string): void {
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid skill name ${JSON.stringify(name)}: expected ${SKILL_NAME_PATTERN}`);
  }
}

/**
 * Validates a URI-relative file path and returns its decoded segments.
 *
 * Rejects `.`/`..` segments, empty segments, backslashes, and NUL bytes so an
 * encoded traversal (`%2e%2e%2f`) cannot escape a skill root.
 */
export function resolveSkillSegments(rawPath: string): string[] {
  const segments = rawPath
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        throw new Error(`Invalid percent-encoding in skill path ${JSON.stringify(rawPath)}`);
      }
    });

  if (segments.length === 0) throw new Error('Skill path must not be empty');
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new Error(`Path traversal rejected in skill path ${JSON.stringify(rawPath)}`);
    }
    // A decoded segment must not smuggle a separator (e.g. `..%2f..%2fsecret`).
    if (segment.includes('/') || segment.includes('\\') || segment.includes('\0')) {
      throw new Error(`Path traversal rejected in skill path ${JSON.stringify(rawPath)}`);
    }
  }
  return segments;
}

/** True when a relative path lives under an allowed support directory. */
export function isSupportPath(relative: string): boolean {
  return SKILL_SUPPORT_DIRS.some((dir) => relative.startsWith(`${dir}/`));
}

function toPosix(relative: string): string {
  return relative.split(path.sep).join('/');
}

async function collectSupportFiles(root: string, dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(path.join(root, dir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) await collectSupportFiles(root, relative, out);
    else if (entry.isFile()) out.push(relative);
  }
}

/**
 * Loads skills from a directory of `<skill>/SKILL.md` trees.
 *
 * Directories without a `SKILL.md` are ignored; `scripts/` and `references/`
 * contents are collected recursively. The returned `root` is the absolute
 * skill directory.
 */
export async function loadSkillsFromDirectory(
  directory: string,
): Promise<{ definition: SkillDefinition; root: string }[]> {
  const root = path.resolve(directory);
  const entries = await readdir(root, { withFileTypes: true });
  const skills: { definition: SkillDefinition; root: string }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillRoot = path.join(root, entry.name);
    let body: string;
    try {
      body = await readFile(path.join(skillRoot, SKILL_ENTRY_FILE), 'utf8');
    } catch {
      continue;
    }
    const relativeFiles: string[] = [];
    for (const dir of SKILL_SUPPORT_DIRS) await collectSupportFiles(skillRoot, dir, relativeFiles);
    const files: SkillFile[] = relativeFiles.map((relative) => ({
      path: toPosix(relative),
      content: '',
      mimeType: mimeTypeForPath(relative),
    }));
    const metadata = parseSkillMetadata(body, entry.name);
    skills.push({
      root: skillRoot,
      definition: {
        name: metadata.name,
        description: metadata.description,
        body,
        files,
        ...(metadata.scopes ? { scopes: metadata.scopes } : {}),
      },
    });
  }
  return skills;
}

function normalizeSkillScopes(definition: SkillDefinition): readonly string[] {
  return [...new Set([...(definition.scopes ?? []), ...(definition.requiredScopes ?? [])])];
}

function buildMemorySkill(definition: SkillDefinition): LoadedSkill {
  assertSkillName(definition.name);
  const files = new Map<string, SkillFile>();
  for (const file of definition.files ?? []) {
    const relative = resolveSkillSegments(file.path).join('/');
    if (!isSupportPath(relative)) {
      throw new Error(`Skill file ${JSON.stringify(file.path)} must live under scripts/ or references/`);
    }
    files.set(relative, { ...file, path: relative, mimeType: file.mimeType ?? mimeTypeForPath(relative) });
  }
  return {
    name: definition.name,
    description: definition.description,
    uri: skillUri(definition.name),
    frontmatter: extractFrontmatter(definition.body),
    scopes: normalizeSkillScopes(definition),
    source: { kind: 'memory', body: definition.body, files },
  };
}

function buildFsSkill(root: string, definition: SkillDefinition): LoadedSkill {
  assertSkillName(definition.name);
  const files = new Set<string>();
  for (const file of definition.files ?? []) {
    const relative = resolveSkillSegments(file.path).join('/');
    if (!isSupportPath(relative)) {
      throw new Error(`Skill file ${JSON.stringify(file.path)} must live under scripts/ or references/`);
    }
    files.add(relative);
  }
  return {
    name: definition.name,
    description: definition.description,
    uri: skillUri(definition.name),
    frontmatter: extractFrontmatter(definition.body),
    scopes: normalizeSkillScopes(definition),
    source: { kind: 'fs', root, files },
  };
}

function skillFileList(skill: LoadedSkill): string[] {
  return skill.source.kind === 'memory' ? [...skill.source.files.keys()] : [...skill.source.files];
}

async function readSkillEntry(skill: LoadedSkill): Promise<string> {
  if (skill.source.kind === 'memory') return skill.source.body;
  return readFile(path.join(skill.source.root, SKILL_ENTRY_FILE), 'utf8');
}

async function readSkillFile(skill: LoadedSkill, relative: string): Promise<SkillFile | undefined> {
  if (skill.source.kind === 'memory') return skill.source.files.get(relative);
  if (!skill.source.files.has(relative)) return undefined;
  const absolute = path.resolve(skill.source.root, relative);
  const contained = path.relative(skill.source.root, absolute);
  if (contained.startsWith('..') || path.isAbsolute(contained)) {
    throw new Error(`Path traversal rejected for skill ${JSON.stringify(skill.name)}`);
  }
  return { path: relative, content: await readFile(absolute, 'utf8'), mimeType: mimeTypeForPath(relative) };
}

function textResult(uri: string, text: string, mimeType: string): ReadResourceResult {
  return { contents: [{ uri, mimeType, text }] };
}

function missingSkillScopes(skill: LoadedSkill, callerScopes?: readonly string[]): string[] {
  if (skill.scopes.length === 0) return [];
  const granted = callerScopes ?? [];
  return skill.scopes.filter((scope) => !granted.includes(scope));
}

function isSkillAuthorized(skill: LoadedSkill, callerScopes?: readonly string[]): boolean {
  return missingSkillScopes(skill, callerScopes).length === 0;
}

function digestFile(content: string): { size: number; sha256: string } {
  const bytes = Buffer.from(content, 'utf8');
  return {
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

async function buildCatalogEntry(skill: LoadedSkill): Promise<SkillCatalogEntry> {
  const files: SkillManifestFile[] = [];
  const bodyContent = await readSkillEntry(skill);
  const bodyDigest = digestFile(bodyContent);
  files.push({
    path: SKILL_ENTRY_FILE,
    uri: skill.uri,
    mimeType: 'text/markdown',
    size: bodyDigest.size,
    sha256: bodyDigest.sha256,
  });

  for (const relative of skillFileList(skill)) {
    const file = await readSkillFile(skill, relative);
    if (!file) continue;
    const digest = digestFile(file.content);
    files.push({
      path: relative,
      uri: `skill://${skill.name}/${relative}`,
      mimeType: file.mimeType ?? mimeTypeForPath(relative),
      size: digest.size,
      sha256: digest.sha256,
    });
  }

  return {
    name: skill.name,
    description: skill.description,
    uri: skill.uri,
    ...(skill.frontmatter !== undefined ? { frontmatter: skill.frontmatter } : {}),
    files,
  };
}

function resolveSkillNameParam(uriOrName: string): string {
  if (uriOrName.startsWith('skill://')) {
    let parsed: URL;
    try {
      parsed = new URL(uriOrName);
    } catch {
      throw new McpError(ErrorCode.InvalidParams, `Invalid skill URI ${JSON.stringify(uriOrName)}`);
    }
    if (parsed.protocol !== 'skill:' || !parsed.host) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid skill URI ${JSON.stringify(uriOrName)}`);
    }
    const pathname = parsed.pathname.replace(/^\//, '');
    if (pathname && pathname !== SKILL_ENTRY_FILE) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Invalid skill URI ${JSON.stringify(uriOrName)}: expected skill://<name>/${SKILL_ENTRY_FILE}`,
      );
    }
    return parsed.host;
  }
  return uriOrName;
}

const SkillsListRequestSchema = z.object({
  method: z.literal('skills/list'),
  params: z.object({
    cursor: z.string().optional(),
  }).optional(),
});

const SkillsGetRequestSchema = z.object({
  method: z.literal('skills/get'),
  params: z.object({
    uri: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
  }),
});

/**
 * Builds a skill provider from in-memory definitions and/or a directory.
 *
 * The directory is loaded eagerly so filesystem errors surface at startup
 * rather than on the first `resources/read`.
 */
export async function createSkillProvider(options: SkillProviderOptions): Promise<SkillProvider> {
  const loaded: LoadedSkill[] = [];
  if (options.directory) {
    for (const { definition, root } of await loadSkillsFromDirectory(options.directory)) {
      loaded.push(buildFsSkill(root, definition));
    }
  }
  for (const definition of options.skills ?? []) loaded.push(buildMemorySkill(definition));

  const seen = new Set<string>();
  for (const skill of loaded) {
    if (seen.has(skill.name)) throw new Error(`Duplicate skill name ${JSON.stringify(skill.name)}`);
    seen.add(skill.name);
  }

  const toIndexEntry = (skill: LoadedSkill): SkillIndexEntry => ({
    name: skill.name,
    description: skill.description,
    uri: skill.uri,
  });

  const entries: SkillIndexEntry[] = loaded.map(toIndexEntry);
  const byName = new Map(loaded.map((skill) => [skill.name, skill]));

  const authorizedSkills = (scopes?: readonly string[]): LoadedSkill[] =>
    loaded.filter((skill) => isSkillAuthorized(skill, scopes));

  const indexForScopes = (scopes?: readonly string[]): string =>
    JSON.stringify(authorizedSkills(scopes).map(toIndexEntry));

  const listCatalog = async (scopes?: readonly string[]): Promise<SkillCatalogEntry[]> =>
    Promise.all(authorizedSkills(scopes).map(buildCatalogEntry));

  const getCatalogEntry = async (uriOrName: string, scopes?: readonly string[]): Promise<SkillCatalogEntry> => {
    const name = resolveSkillNameParam(uriOrName);
    if (!SKILL_NAME_PATTERN.test(name)) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid skill name ${JSON.stringify(name)}`);
    }
    const skill = byName.get(name);
    if (!skill) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown skill ${JSON.stringify(name)}`);
    }
    const missing = missingSkillScopes(skill, scopes);
    if (missing.length > 0) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Missing required scope(s) for skill ${JSON.stringify(name)}: ${missing.join(', ')}`,
      );
    }
    return buildCatalogEntry(skill);
  };

  const listResources = (scopes?: readonly string[]): Resource[] => {
    const resources: Resource[] = [];
    for (const skill of authorizedSkills(scopes)) {
      resources.push({
        uri: skill.uri,
        name: `${skill.name}/${SKILL_ENTRY_FILE}`,
        description: skill.description,
        mimeType: 'text/markdown',
      });
      for (const relative of skillFileList(skill)) {
        resources.push({
          uri: `skill://${skill.name}/${relative}`,
          name: `${skill.name}/${relative}`,
          mimeType: mimeTypeForPath(relative),
        });
      }
    }
    return resources;
  };

  const read = async (
    uri: URL,
    variables?: Record<string, string>,
    scopes?: readonly string[],
  ): Promise<ReadResourceResult> => {
    if (uri.toString() === SKILL_INDEX_URI) {
      return textResult(SKILL_INDEX_URI, indexForScopes(scopes), 'application/json');
    }
    const name = variables?.name ?? uri.host;
    const rawFile = variables?.file ?? uri.pathname.replace(/^\//, '');
    assertSkillName(name);
    const skill = byName.get(name);
    if (!skill) throw new Error(`Unknown skill ${JSON.stringify(name)}`);

    const missing = missingSkillScopes(skill, scopes);
    if (missing.length > 0) {
      throw new Error(`Missing required scope(s) for skill ${JSON.stringify(name)}: ${missing.join(', ')}`);
    }

    const relative = resolveSkillSegments(rawFile).join('/');
    if (relative === SKILL_ENTRY_FILE) {
      return textResult(uri.toString(), await readSkillEntry(skill), 'text/markdown');
    }
    if (!isSupportPath(relative)) {
      throw new Error(`Skill resource ${JSON.stringify(relative)} must live under scripts/ or references/`);
    }
    const file = await readSkillFile(skill, relative);
    if (!file) throw new Error(`Skill resource ${JSON.stringify(relative)} not found`);
    return textResult(uri.toString(), file.content, file.mimeType ?? mimeTypeForPath(relative));
  };

  return {
    skills: entries,
    index: (scopes?: readonly string[]) => indexForScopes(scopes),
    list: listCatalog,
    get: getCatalogEntry,
    register(server: McpServer, context?: SkillRegisterContext): void {
      const resolveScopes = (extra?: { authInfo?: { scopes?: readonly string[] } }): readonly string[] | undefined =>
        context?.scopes ?? extra?.authInfo?.scopes;

      server.server.registerCapabilities({
        extensions: {
          [SKILLS_EXTENSION_ID]: {},
        },
      });

      server.registerResource(
        'skill-index',
        SKILL_INDEX_URI,
        {
          title: 'Skill index',
          description: 'Compact index of available skills ({ name, description, uri }).',
          mimeType: 'application/json',
        },
        async (_uri, extra) => textResult(SKILL_INDEX_URI, indexForScopes(resolveScopes(extra)), 'application/json'),
      );

      const template = new ResourceTemplate('skill://{name}/{+file}', {
        list: (extra) => ({ resources: listResources(resolveScopes(extra)) }),
      });

      server.registerResource(
        'skill',
        template,
        {
          title: 'Skill',
          description: 'Skill body and supporting scripts/references (SEP-2640).',
        },
        async (uri, variables, extra) => read(uri, variables as Record<string, string>, resolveScopes(extra)),
      );

      server.server.setRequestHandler(SkillsListRequestSchema, async (_rpc, extra) => ({
        skills: await listCatalog(resolveScopes(extra)),
      }));

      server.server.setRequestHandler(SkillsGetRequestSchema, async (rpc, extra) => {
        const target = rpc.params.uri ?? rpc.params.name;
        if (!target) {
          throw new McpError(ErrorCode.InvalidParams, 'Missing required parameter: uri');
        }
        return {
          skill: await getCatalogEntry(target, resolveScopes(extra)),
        };
      });
    },
  };
}
