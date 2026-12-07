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

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ReadResourceResult, Resource } from '@modelcontextprotocol/sdk/types.js';

export const SKILL_INDEX_URI = 'skill://index.json';
export const SKILL_ENTRY_FILE = 'SKILL.md';
export const SKILL_SUPPORT_DIRS = ['scripts', 'references'] as const;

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
}

/** Compact index entry returned by `skill://index.json`. */
export interface SkillIndexEntry {
  name: string;
  description: string;
  uri: string;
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
  source: SkillSource;
}

export interface SkillProvider {
  /** Loaded skills in registration order. */
  readonly skills: readonly SkillIndexEntry[];
  /** Compact JSON index (array of `{ name, description, uri }`). */
  index(): string;
  /** Registers `skill://index.json` + the `skill://<name>/...` template. */
  register(server: McpServer): void;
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

/**
 * Extracts `name` / `description` from a leading `---` frontmatter block, or
 * falls back to the first non-heading line of the body.
 */
export function parseSkillMetadata(
  body: string,
  fallbackName: string,
): { name: string; description: string } {
  let name = fallbackName;
  let description = '';
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body);
  if (frontmatter) {
    for (const line of frontmatter[1]!.split(/\r?\n/)) {
      const match = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line.trim());
      if (!match) continue;
      const key = match[1]!.toLowerCase();
      const value = match[2]!.trim().replace(/^["']|["']$/g, '');
      if (key === 'name' && value) name = value;
      if (key === 'description' && value) description = value;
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
  return { name, description };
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
      definition: { name: metadata.name, description: metadata.description, body, files },
    });
  }
  return skills;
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

  const entries: SkillIndexEntry[] = loaded.map((skill) => ({
    name: skill.name,
    description: skill.description,
    uri: skill.uri,
  }));
  const byName = new Map(loaded.map((skill) => [skill.name, skill]));

  const listResources = (): Resource[] => {
    const resources: Resource[] = [];
    for (const skill of loaded) {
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

  const read = async (uri: URL, variables?: Record<string, string>): Promise<ReadResourceResult> => {
    if (uri.toString() === SKILL_INDEX_URI) {
      return textResult(SKILL_INDEX_URI, JSON.stringify(entries), 'application/json');
    }
    const name = variables?.name ?? uri.host;
    const rawFile = variables?.file ?? uri.pathname.replace(/^\//, '');
    assertSkillName(name);
    const skill = byName.get(name);
    if (!skill) throw new Error(`Unknown skill ${JSON.stringify(name)}`);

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
    index: () => JSON.stringify(entries),
    register(server: McpServer): void {
      server.registerResource(
        'skill-index',
        SKILL_INDEX_URI,
        {
          title: 'Skill index',
          description: 'Compact index of available skills ({ name, description, uri }).',
          mimeType: 'application/json',
        },
        async () => textResult(SKILL_INDEX_URI, JSON.stringify(entries), 'application/json'),
      );

      const template = new ResourceTemplate('skill://{name}/{+file}', {
        list: () => ({ resources: listResources() }),
      });

      server.registerResource(
        'skill',
        template,
        {
          title: 'Skill',
          description: 'Skill body and supporting scripts/references (SEP-2640).',
        },
        async (uri, variables) => read(uri, variables as Record<string, string>),
      );
    },
  };
}
