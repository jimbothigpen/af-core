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
import { open, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
// js-yaml 4.3.3 ships no type declarations and @types/js-yaml is not a dependency; the
// bindings are typed locally below (`yamlLoad`).
// @ts-ignore TS7016: untyped module
import { JSON_SCHEMA, load as rawYamlLoad } from 'js-yaml';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { ResourceTemplate, ProtocolErrorCode, ProtocolError, type ReadResourceResult, type Resource } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { isPlainObject } from '../auth/util.js';
import {
  defaultScopeMatcher,
  type McpAuthContext,
  type McpScopeMatcher,
  type McpToolAuditEvent,
} from './server.js';
import { redactDbError } from '../db/errors.js';
import { redactSensitiveFields } from '../ops/logger.js';
import { errorMessage } from '../ops/error-message.js';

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

/** One file of a skill on the `SEP-2640` Final wire (`resources[]`). */
export interface SkillWireResource {
  uri: string;
  /** `sha256:` + 64 lowercase hex of the file's raw bytes. */
  digest: string;
  /** Byte length of the file's raw content. */
  size: number;
}

/** Skill entry on the `SEP-2640` Final wire (`skills/list` entries and the `skills/get` result). */
export interface SkillWireEntry {
  uri: string;
  /** The `SKILL.md` YAML frontmatter rendered verbatim as a JSON object. */
  frontmatter: Record<string, unknown>;
  resources: SkillWireResource[];
}

/** Optional per-request registration context for {@link SkillProvider.register}. */
export interface SkillRegisterContext {
  scopes?: readonly string[];
  scopeMatcher?: McpScopeMatcher;
  auth?: McpAuthContext;
  tenantId?: string;
  onAudit?: (event: McpToolAuditEvent) => void | Promise<void>;
}

/** File metadata returned by a {@link LazySkillSource}. */
export interface LazySkillFileMeta {
  /** POSIX-style relative path, e.g. `SKILL.md`, `scripts/run.sh`, or `references/doc.md`. */
  path: string;
  mimeType?: string;
  /** Byte length of the raw file content (avoids eager body reads for `skills/list` / `skills/get`). */
  size?: number;
  /** Bare 64-character lowercase hex SHA-256 digest. */
  sha256?: string;
}

/** Skill metadata entry returned by {@link LazySkillSource.load}. */
export interface LazySkillEntry {
  /**
   * `<name>` or namespaced `<svc>/<name>`, served at `skill://<name>/SKILL.md`.
   * `SEP-2640` requires the frontmatter `name` to equal the final segment.
   */
  name: string;
  description: string;
  /** Raw YAML frontmatter (text between `---` fences) for `SEP-2640` `skills/list` and `skills/get`. */
  frontmatter?: string;
  /** Scopes the caller must hold to discover or read this skill. */
  scopes?: readonly string[];
  /** Alias for `scopes` (`SEP-2640` / frontmatter compatibility). */
  requiredScopes?: readonly string[];
  /** Optional metadata for `SKILL.md` and/or supporting files (`scripts/...`, `references/...`). */
  files?: readonly LazySkillFileMeta[];
  /** Byte length of `SKILL.md` when not supplied via `files`. */
  size?: number;
  /** Bare 64-character lowercase hex SHA-256 digest of `SKILL.md` when not supplied via `files`. */
  sha256?: string;
  /** Optional inline `SKILL.md` body if already loaded; otherwise `readFile` is called lazily. */
  body?: string;
}

/** Optional structured result from {@link LazySkillSource.readFile}. */
export interface LazySkillReadResult {
  content: string | Uint8Array;
  mimeType?: string;
}

/** Event passed to `onRead` when a skill entry or supporting file is read via `resources/read`. */
export interface SkillReadEvent {
  skillName: string;
  path: string;
  uri: string;
  mimeType: string;
  size: number;
  context?: SkillRegisterContext;
}

/** Per-caller lazy skill source for {@link SkillProviderOptions}. */
export interface LazySkillSource {
  /** Resolves skill metadata for the current caller without loading bodies up front. */
  load(context?: SkillRegisterContext): readonly LazySkillEntry[] | Promise<readonly LazySkillEntry[]>;
  /** Lazily reads `SKILL.md` or a supporting file (`scripts/...` or `references/...`). */
  readFile(
    skillName: string,
    filePath: string,
    context?: SkillRegisterContext,
  ):
    | string
    | Uint8Array
    | LazySkillReadResult
    | undefined
    | null
    | Promise<string | Uint8Array | LazySkillReadResult | undefined | null>;
  /** Optional hook invoked after a skill entry or supporting file is read. */
  onRead?: (event: SkillReadEvent) => void | Promise<void>;
}

export interface SkillProviderOptions {
  /** In-memory skills. */
  skills?: SkillDefinition[];
  /** Directory of `<skill>/SKILL.md` trees. */
  directory?: string;
  /** Per-caller lazy skill source (`load` / `readFile` / `onRead`). */
  source?: LazySkillSource;
  /** Optional hook invoked after a skill entry or supporting file is read. */
  onRead?: (event: SkillReadEvent) => void | Promise<void>;
}

type SkillSource =
  | { kind: 'memory'; body: string; files: Map<string, SkillFile> }
  | { kind: 'fs'; root: string; files: Map<string, string | undefined> }
  | {
      kind: 'lazy';
      body?: string;
      entryMeta?: { size?: number; sha256?: string };
      files: Map<string, LazySkillFileMeta>;
      readFile: LazySkillSource['readFile'];
      onRead?: LazySkillSource['onRead'];
    };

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
  index(scopes?: readonly string[], scopeMatcher?: McpScopeMatcher): string;
  /** Lists authorized skill catalog entries (`SEP-2640` `skills/list`). */
  list(scopes?: readonly string[], scopeMatcher?: McpScopeMatcher): Promise<SkillCatalogEntry[]>;
  /** Gets a single skill catalog entry by `skill://` URI or name (`SEP-2640` `skills/get`). */
  get(uriOrName: string, scopes?: readonly string[], scopeMatcher?: McpScopeMatcher): Promise<SkillCatalogEntry>;
  /** Registers `skill://index.json`, `skill://<name>/...`, `skills/list`, `skills/get`, and the `SEP-2640` capability. */
  register(server: McpServer, context?: SkillRegisterContext): void;
}

/**
 * `<name>` or `<svc>/<name>`. The second segment may not be `scripts`,
 * `references` or `SKILL.md`, which would be ambiguous with a file of skill `<svc>`.
 */
const SKILL_NAME_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/(?!(?:scripts|references|SKILL\.md)$)[A-Za-z0-9][A-Za-z0-9._-]*)?$/;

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
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
};

const TEXT_APPLICATION_TYPES = new Set([
  'application/json',
  'application/yaml',
  'application/x-yaml',
  'application/xml',
  'application/javascript',
  'application/typescript',
]);

function isTextMimeType(mimeType: string): boolean {
  const base = mimeType.split(';', 1)[0]!.trim().toLowerCase();
  return (
    base.startsWith('text/') ||
    TEXT_APPLICATION_TYPES.has(base) ||
    base.endsWith('+json') ||
    base.endsWith('+xml')
  );
}

const MIME_PROBE_BYTES = 65_536;

function isValidUtf8(bytes: Uint8Array, truncatedAtBoundary = false): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncatedAtBoundary });
    return true;
  } catch {
    return false;
  }
}

function mimeTypeFromProbe(filePath: string, probe: Uint8Array, truncatedAtBoundary: boolean): string {
  const known = MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()];
  if (known !== undefined) return known;
  return isValidUtf8(probe, truncatedAtBoundary) ? 'text/plain' : 'application/octet-stream';
}

async function probeFileMimeType(absolutePath: string, relativePath: string): Promise<string> {
  const known = MIME_BY_EXTENSION[path.extname(relativePath).toLowerCase()];
  if (known !== undefined) return known;
  let handle;
  try {
    handle = await open(absolutePath, 'r');
    const buffer = Buffer.allocUnsafe(MIME_PROBE_BYTES);
    let offset = 0;
    while (offset < MIME_PROBE_BYTES) {
      const { bytesRead } = await handle.read(buffer, offset, MIME_PROBE_BYTES - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return mimeTypeFromProbe(relativePath, buffer.subarray(0, offset), offset === MIME_PROBE_BYTES);
  } catch {
    return mimeTypeForPath(relativePath);
  } finally {
    await handle?.close();
  }
}

/**
 * Resolves a MIME type from a file path, defaulting to `text/plain` when `bytes`
 * are omitted or valid UTF-8, and `application/octet-stream` for non-UTF-8 bytes
 * on an unknown extension.
 */
export function mimeTypeForPath(filePath: string, bytes?: Uint8Array): string {
  const known = MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()];
  if (known !== undefined) return known;
  if (bytes !== undefined && !isValidUtf8(bytes)) return 'application/octet-stream';
  return 'text/plain';
}

function skillUri(name: string): string {
  return `skill://${name}/${SKILL_ENTRY_FILE}`;
}

function extractFrontmatter(body: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body);
  return match ? match[1] : undefined;
}

/** Largest accepted YAML frontmatter block, in UTF-8 bytes. */
export const MAX_SKILL_FRONTMATTER_BYTES = 65_536;
/** Largest accepted number of parsed frontmatter nodes (guards against alias expansion). */
const MAX_FRONTMATTER_NODES = 10_000;

const yamlLoad = rawYamlLoad as (input: string, options: { schema: unknown }) => unknown;

/** Rejects values that cannot round-trip through JSON without loss. */
function assertJsonSafe(root: unknown): void {
  let nodes = 0;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (++nodes > MAX_FRONTMATTER_NODES) {
      throw new Error(`frontmatter exceeds ${MAX_FRONTMATTER_NODES} nodes`);
    }
    if (value === null || typeof value === 'string' || typeof value === 'boolean') continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('frontmatter contains a non-finite number (.inf/.nan)');
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
        throw new Error('frontmatter contains an integer beyond the safe range');
      }
      continue;
    }
    if (Array.isArray(value)) {
      stack.push(...value);
      continue;
    }
    if (isPlainObject(value)) {
      stack.push(...Object.values(value));
      continue;
    }
    throw new Error('frontmatter contains a value that is not representable as JSON');
  }
}

/**
 * Parses a `SKILL.md` YAML frontmatter block (the text between the `---` fences)
 * into a JSON object, verbatim: every author-written field is kept.
 *
 * Uses the YAML JSON schema (no custom tags, timestamps or functions), rejects
 * duplicate keys, blocks over {@link MAX_SKILL_FRONTMATTER_BYTES}, non-mapping
 * documents and values JSON cannot represent. Never falls back to a lossy parse.
 */
export function parseSkillFrontmatter(raw: string): Record<string, unknown> {
  if (Buffer.byteLength(raw, 'utf8') > MAX_SKILL_FRONTMATTER_BYTES) {
    throw new Error(`frontmatter exceeds ${MAX_SKILL_FRONTMATTER_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = yamlLoad(raw, { schema: JSON_SCHEMA });
  } catch (error) {
    throw new Error(`invalid YAML frontmatter: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
  }
  if (!isPlainObject(parsed)) throw new Error('frontmatter must be a YAML mapping');
  assertJsonSafe(parsed);
  return parsed;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SHA256_WIRE_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** Converts an internal digest (64 lowercase hex) to the wire form `sha256:<hex>`. Rejects any other input. */
export function sha256HexToWireDigest(hex: string): string {
  if (!SHA256_HEX_PATTERN.test(hex)) {
    throw new Error('Expected a bare 64-character lowercase hex sha256 (internal form)');
  }
  return `sha256:${hex}`;
}

/** Converts a wire digest `sha256:<hex>` to the internal bare hex form. Rejects any other input. */
export function wireDigestToSha256Hex(digest: string): string {
  if (!SHA256_WIRE_PATTERN.test(digest)) {
    throw new Error('Expected a sha256:<64 lowercase hex> wire digest');
  }
  return digest.slice('sha256:'.length);
}

/**
 * Converts an internal {@link SkillCatalogEntry} to the `SEP-2640` Final wire entry.
 *
 * Throws when the skill cannot be served conformantly: no frontmatter, invalid
 * YAML, missing `name`/`description`, or a `name` that differs from the skill's
 * URI path segment.
 */
export function toSkillWireEntry(entry: SkillCatalogEntry): SkillWireEntry {
  if (entry.frontmatter === undefined) {
    throw new Error(`Skill ${JSON.stringify(entry.name)} has no YAML frontmatter; SEP-2640 requires it`);
  }
  let frontmatter: Record<string, unknown>;
  try {
    frontmatter = parseSkillFrontmatter(entry.frontmatter);
  } catch (error) {
    throw new Error(`Skill ${JSON.stringify(entry.name)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const key of ['name', 'description'] as const) {
    const value = frontmatter[key];
    if (typeof value !== 'string' || value === '') {
      throw new Error(`Skill ${JSON.stringify(entry.name)}: frontmatter.${key} must be a non-empty string`);
    }
  }
  if (frontmatter.name !== entry.name.split('/').pop() || entry.uri !== skillUri(entry.name)) {
    throw new Error(
      `Skill ${JSON.stringify(entry.name)}: frontmatter.name ${JSON.stringify(frontmatter.name)} must equal the skill name (final path segment) in ${entry.uri}`,
    );
  }
  return {
    uri: entry.uri,
    frontmatter,
    resources: entry.files.map((file) => ({
      uri: file.uri,
      digest: sha256HexToWireDigest(file.sha256),
      size: file.size,
    })),
  };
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
    let metadata: Record<string, unknown>;
    try {
      metadata = parseSkillFrontmatter(frontmatter);
    } catch (error) {
      throw new Error(`Skill ${JSON.stringify(fallbackName)}: invalid YAML frontmatter: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const [key, value] of Object.entries(metadata)) {
      const normalizedKey = key.toLowerCase();
      if (normalizedKey === 'name' && typeof value === 'string' && value) name = value;
      if (normalizedKey === 'description' && typeof value === 'string' && value) description = value;
      if (normalizedKey === 'scopes' || normalizedKey === 'requiredscopes' || normalizedKey === 'required_scopes') {
        let parsed: string[];
        if (typeof value === 'string') {
          parsed = value.split(',').map((scope) => scope.trim()).filter((scope) => scope.length > 0);
        } else if (Array.isArray(value) && value.every((scope): scope is string => typeof scope === 'string')) {
          parsed = value;
        } else {
          throw new Error(`${key} must be a list of strings or a comma-separated string`);
        }
        if (parsed.length > 0) scopes = [...new Set([...(scopes ?? []), ...parsed])];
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
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      console.warn(
        `Failed to read support directory ${JSON.stringify(dir)} in ${JSON.stringify(path.basename(root))}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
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
      const raw = await readFile(path.join(skillRoot, SKILL_ENTRY_FILE));
      body = raw.toString('utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        console.warn(
          `Skipping skill directory ${JSON.stringify(entry.name)}: failed to read ${SKILL_ENTRY_FILE}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      continue;
    }
    const relativeFiles: string[] = [];
    for (const dir of SKILL_SUPPORT_DIRS) await collectSupportFiles(skillRoot, dir, relativeFiles);
    const files: SkillFile[] = [];
    for (const relative of relativeFiles) {
      files.push({
        path: toPosix(relative),
        content: '',
        mimeType: await probeFileMimeType(path.join(skillRoot, relative), relative),
      });
    }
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
  const metadata = parseSkillMetadata(definition.body, definition.name);
  return [...new Set([...(definition.scopes ?? []), ...(definition.requiredScopes ?? []), ...(metadata.scopes ?? [])])];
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
  const files = new Map<string, string | undefined>();
  for (const file of definition.files ?? []) {
    const relative = resolveSkillSegments(file.path).join('/');
    if (!isSupportPath(relative)) {
      throw new Error(`Skill file ${JSON.stringify(file.path)} must live under scripts/ or references/`);
    }
    files.set(relative, file.mimeType ?? MIME_BY_EXTENSION[path.extname(relative).toLowerCase()]);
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

function buildLazySkill(entry: LazySkillEntry, source: LazySkillSource): LoadedSkill {
  assertSkillName(entry.name);
  const frontmatter = entry.frontmatter ?? (entry.body !== undefined ? extractFrontmatter(entry.body) : undefined);
  let parsedScopes: string[] = [];
  if (entry.body !== undefined) {
    parsedScopes = parseSkillMetadata(entry.body, entry.name).scopes ?? [];
  } else if (frontmatter !== undefined) {
    parsedScopes = parseSkillMetadata(`---\n${frontmatter}\n---\n`, entry.name).scopes ?? [];
  }
  const scopes = [...new Set([...(entry.scopes ?? []), ...(entry.requiredScopes ?? []), ...parsedScopes])];

  let entryMeta: { size?: number; sha256?: string } | undefined =
    entry.size !== undefined || entry.sha256 !== undefined
      ? { size: entry.size, sha256: entry.sha256 }
      : undefined;

  const files = new Map<string, LazySkillFileMeta>();
  for (const file of entry.files ?? []) {
    const relative = resolveSkillSegments(file.path).join('/');
    if (relative === SKILL_ENTRY_FILE) {
      entryMeta = {
        size: file.size ?? entryMeta?.size,
        sha256: file.sha256 ?? entryMeta?.sha256,
      };
      continue;
    }
    if (!isSupportPath(relative)) {
      throw new Error(`Skill file ${JSON.stringify(file.path)} must live under scripts/ or references/`);
    }
    files.set(relative, {
      ...file,
      path: relative,
      mimeType: file.mimeType ?? mimeTypeForPath(relative),
    });
  }

  return {
    name: entry.name,
    description: entry.description,
    uri: skillUri(entry.name),
    ...(frontmatter !== undefined ? { frontmatter } : {}),
    scopes,
    source: {
      kind: 'lazy',
      ...(entry.body !== undefined ? { body: entry.body } : {}),
      ...(entryMeta ? { entryMeta } : {}),
      files,
      readFile: source.readFile,
      onRead: source.onRead,
    },
  };
}

function skillFileList(skill: LoadedSkill): string[] {
  return [...skill.source.files.keys()];
}

interface SkillFileBytes {
  path: string;
  bytes: Buffer;
  mimeType: string;
}

function sanitizeFsReadError(skillName: string, relative: string, error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') {
    return new Error(`Skill resource ${JSON.stringify(relative)} not found`);
  }
  return new Error(
    `Skill ${JSON.stringify(skillName)} resource ${JSON.stringify(relative)} could not be read${code ? ` (${code})` : ''}`,
  );
}

function toBufferAndMime(
  raw: string | Uint8Array | LazySkillReadResult,
  relative: string,
  fallbackMimeType?: string,
): { bytes: Buffer; mimeType: string } {
  if (typeof raw === 'string') {
    const bytes = Buffer.from(raw, 'utf8');
    return { bytes, mimeType: fallbackMimeType ?? mimeTypeForPath(relative, bytes) };
  }
  if (raw instanceof Uint8Array) {
    const bytes = Buffer.from(raw);
    return { bytes, mimeType: fallbackMimeType ?? mimeTypeForPath(relative, bytes) };
  }
  const bytes = typeof raw.content === 'string' ? Buffer.from(raw.content, 'utf8') : Buffer.from(raw.content);
  return { bytes, mimeType: raw.mimeType ?? fallbackMimeType ?? mimeTypeForPath(relative, bytes) };
}

async function readSkillEntryBytes(skill: LoadedSkill, context?: SkillRegisterContext): Promise<Buffer> {
  if (skill.source.kind === 'memory') return Buffer.from(skill.source.body, 'utf8');
  if (skill.source.kind === 'lazy') {
    if (skill.source.body !== undefined) return Buffer.from(skill.source.body, 'utf8');
    const raw = await skill.source.readFile(skill.name, SKILL_ENTRY_FILE, context);
    if (raw === undefined || raw === null) {
      throw new Error(`Skill resource ${JSON.stringify(SKILL_ENTRY_FILE)} not found`);
    }
    return toBufferAndMime(raw, SKILL_ENTRY_FILE, 'text/markdown').bytes;
  }
  try {
    return await readFile(path.join(skill.source.root, SKILL_ENTRY_FILE));
  } catch (error) {
    throw sanitizeFsReadError(skill.name, SKILL_ENTRY_FILE, error);
  }
}

async function readSkillFileBytes(
  skill: LoadedSkill,
  relative: string,
  context?: SkillRegisterContext,
): Promise<SkillFileBytes | undefined> {
  if (skill.source.kind === 'memory') {
    const file = skill.source.files.get(relative);
    if (!file) return undefined;
    const bytes = Buffer.from(file.content, 'utf8');
    return {
      path: relative,
      bytes,
      mimeType: file.mimeType ?? mimeTypeForPath(relative, bytes),
    };
  }
  if (skill.source.kind === 'lazy') {
    const meta = skill.source.files.get(relative);
    if (!meta) return undefined;
    const raw = await skill.source.readFile(skill.name, relative, context);
    if (raw === undefined || raw === null) return undefined;
    const { bytes, mimeType } = toBufferAndMime(raw, relative, meta.mimeType);
    return { path: relative, bytes, mimeType };
  }
  if (!skill.source.files.has(relative)) return undefined;
  const absolute = path.resolve(skill.source.root, relative);
  const contained = path.relative(skill.source.root, absolute);
  if (contained.startsWith('..') || path.isAbsolute(contained)) {
    throw new Error(`Path traversal rejected for skill ${JSON.stringify(skill.name)}`);
  }
  try {
    const bytes = await readFile(absolute);
    let mimeType = skill.source.files.get(relative);
    if (mimeType === undefined) {
      mimeType = mimeTypeFromProbe(
        relative,
        bytes.subarray(0, MIME_PROBE_BYTES),
        bytes.byteLength >= MIME_PROBE_BYTES,
      );
      skill.source.files.set(relative, mimeType);
    }
    return { path: relative, bytes, mimeType };
  } catch (error) {
    throw sanitizeFsReadError(skill.name, relative, error);
  }
}

async function resolveSupportMimeType(skill: LoadedSkill, relative: string): Promise<string> {
  if (skill.source.kind === 'memory' || skill.source.kind === 'lazy') {
    return skill.source.files.get(relative)?.mimeType ?? mimeTypeForPath(relative);
  }
  const cached = skill.source.files.get(relative);
  if (cached !== undefined) return cached;
  const known = MIME_BY_EXTENSION[path.extname(relative).toLowerCase()];
  if (known !== undefined) {
    skill.source.files.set(relative, known);
    return known;
  }
  const absolute = path.resolve(skill.source.root, relative);
  const contained = path.relative(skill.source.root, absolute);
  if (contained.startsWith('..') || path.isAbsolute(contained)) {
    return mimeTypeForPath(relative);
  }
  const detected = await probeFileMimeType(absolute, relative);
  skill.source.files.set(relative, detected);
  return detected;
}

function textResult(uri: string, text: string, mimeType: string): ReadResourceResult {
  return { contents: [{ uri, mimeType, text }] };
}

function resourceResult(uri: string, bytes: Buffer, mimeType: string): ReadResourceResult {
  if (isTextMimeType(mimeType)) {
    return textResult(uri, bytes.toString('utf8'), mimeType);
  }
  return { contents: [{ uri, mimeType, blob: bytes.toString('base64') }] };
}

function missingSkillScopes(
  skill: LoadedSkill,
  callerScopes?: readonly string[],
  scopeMatcher: McpScopeMatcher = defaultScopeMatcher,
  auth?: McpAuthContext,
): string[] {
  if (skill.scopes.length === 0) return [];
  const granted = callerScopes ?? [];
  return skill.scopes.filter((scope) => !scopeMatcher(granted, scope, auth));
}

function isSkillAuthorized(
  skill: LoadedSkill,
  callerScopes?: readonly string[],
  scopeMatcher: McpScopeMatcher = defaultScopeMatcher,
  auth?: McpAuthContext,
): boolean {
  return missingSkillScopes(skill, callerScopes, scopeMatcher, auth).length === 0;
}

async function auditSkillScopeRefusal(
  onAudit: SkillRegisterContext['onAudit'],
  tool: 'skills/get' | 'resources/read',
  skillName: string,
  missingScopes: readonly string[],
  callerScopes?: readonly string[],
  auth?: McpAuthContext,
  tenantId?: string,
): Promise<void> {
  if (!onAudit) return;
  try {
    await onAudit({
      tool,
      subject: auth?.subject,
      authMethod: auth?.authMethod,
      tenantId: tenantId ?? auth?.tenantId ?? 'default',
      scopes: [...(callerScopes ?? auth?.scopes ?? [])],
      ok: false,
      durationMs: 0,
      outputChars: 0,
      truncated: false,
      error: `Missing required scope(s) for skill ${JSON.stringify(skillName)}: ${missingScopes.join(', ')}`,
    });
  } catch (error) {
    console.warn(
      'MCP skill audit hook failed:',
      redactDbError(error),
    );
  }
}

function digestBytes(bytes: Buffer): { size: number; sha256: string } {
  return {
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

async function buildCatalogEntry(skill: LoadedSkill, context?: SkillRegisterContext): Promise<SkillCatalogEntry> {
  const files: SkillManifestFile[] = [];
  if (
    skill.source.kind === 'lazy' &&
    skill.source.entryMeta?.size !== undefined &&
    skill.source.entryMeta?.sha256 !== undefined
  ) {
    files.push({
      path: SKILL_ENTRY_FILE,
      uri: skill.uri,
      mimeType: 'text/markdown',
      size: skill.source.entryMeta.size,
      sha256: skill.source.entryMeta.sha256,
    });
  } else {
    const bodyBytes = await readSkillEntryBytes(skill, context);
    const bodyDigest = digestBytes(bodyBytes);
    files.push({
      path: SKILL_ENTRY_FILE,
      uri: skill.uri,
      mimeType: 'text/markdown',
      size: bodyDigest.size,
      sha256: bodyDigest.sha256,
    });
  }

  for (const relative of skillFileList(skill)) {
    if (skill.source.kind === 'lazy') {
      const meta = skill.source.files.get(relative);
      if (meta?.size !== undefined && meta?.sha256 !== undefined) {
        files.push({
          path: relative,
          uri: `skill://${skill.name}/${relative}`,
          mimeType: meta.mimeType ?? mimeTypeForPath(relative),
          size: meta.size,
          sha256: meta.sha256,
        });
        continue;
      }
    }
    const file = await readSkillFileBytes(skill, relative, context);
    if (!file) continue;
    const digest = digestBytes(file.bytes);
    files.push({
      path: relative,
      uri: `skill://${skill.name}/${relative}`,
      mimeType: file.mimeType,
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

function skillError(message: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, `MCP error ${ProtocolErrorCode.InvalidParams}: ${message}`);
}

function resolveSkillNameParam(uriOrName: string): string {
  if (uriOrName.startsWith('skill://')) {
    let parsed: URL;
    try {
      parsed = new URL(uriOrName);
    } catch {
      throw skillError(`Invalid skill URI ${JSON.stringify(uriOrName)}`);
    }
    if (parsed.protocol !== 'skill:' || !parsed.host) {
      throw skillError(`Invalid skill URI ${JSON.stringify(uriOrName)}`);
    }
    const segments = parsed.pathname.split('/').slice(1);
    if (segments.at(-1) === SKILL_ENTRY_FILE) segments.pop();
    else if (segments.length === 1 && segments[0] === '') segments.pop();
    const name = [parsed.host, ...segments].join('/');
    if (!SKILL_NAME_PATTERN.test(name)) {
      throw skillError(
        `Invalid skill URI ${JSON.stringify(uriOrName)}: expected skill://<name>/${SKILL_ENTRY_FILE}`,
      );
    }
    return name;
  }
  return uriOrName;
}

const SkillsListParamsSchema = z.object({
  cursor: z.string().optional(),
}).optional();

const SkillsGetParamsSchema = z.object({
  uri: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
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
  const staticByName = new Map(loaded.map((skill) => [skill.name, skill]));

  const resolveSkillStore = async (
    context?: SkillRegisterContext,
  ): Promise<{ list: LoadedSkill[]; byName: Map<string, LoadedSkill> }> => {
    if (!options.source) return { list: loaded, byName: staticByName };
    const lazyEntries = await options.source.load(context);
    const combined = [...loaded];
    const combinedByName = new Map(staticByName);
    for (const entry of lazyEntries) {
      const built = buildLazySkill(entry, options.source);
      if (combinedByName.has(built.name)) {
        throw new Error(`Duplicate skill name ${JSON.stringify(built.name)}`);
      }
      combined.push(built);
      combinedByName.set(built.name, built);
    }
    return { list: combined, byName: combinedByName };
  };

  type SkillStoreLoader = () => Promise<{ list: LoadedSkill[]; byName: Map<string, LoadedSkill> }>;

  const emitOnRead = async (
    skill: LoadedSkill,
    relative: string,
    uri: string,
    mimeType: string,
    size: number,
    context?: SkillRegisterContext,
  ): Promise<void> => {
    const event: SkillReadEvent = {
      skillName: skill.name,
      path: relative,
      uri,
      mimeType,
      size,
      ...(context ? { context } : {}),
    };
    const hooks = [
      skill.source.kind === 'lazy' ? skill.source.onRead : undefined,
      options.onRead,
    ].filter((hook): hook is NonNullable<typeof hook> => hook !== undefined);
    for (const hook of hooks) {
      try {
        await hook(event);
      } catch (error) {
        console.warn(
          'MCP skill onRead hook failed:',
          redactDbError(error),
        );
      }
    }
  };

  const authorizedStaticSkills = (
    scopes?: readonly string[],
    scopeMatcher?: McpScopeMatcher,
    auth?: McpAuthContext,
  ): LoadedSkill[] => loaded.filter((skill) => isSkillAuthorized(skill, scopes, scopeMatcher, auth));

  const indexForScopes = (
    scopes?: readonly string[],
    scopeMatcher?: McpScopeMatcher,
    auth?: McpAuthContext,
    skillList: readonly LoadedSkill[] = loaded,
  ): string =>
    JSON.stringify(
      skillList.filter((skill) => isSkillAuthorized(skill, scopes, scopeMatcher, auth)).map(toIndexEntry),
    );

  const listCatalog = async (
    loadStore: SkillStoreLoader,
    scopes?: readonly string[],
    scopeMatcher?: McpScopeMatcher,
    auth?: McpAuthContext,
    context?: SkillRegisterContext,
  ): Promise<SkillCatalogEntry[]> => {
    const store = await loadStore();
    const skills = store.list.filter((skill) => isSkillAuthorized(skill, scopes, scopeMatcher, auth));
    const results = await Promise.allSettled(skills.map((skill) => buildCatalogEntry(skill, context)));
    const entriesOut: SkillCatalogEntry[] = [];
    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      if (result.status === 'fulfilled') {
        entriesOut.push(result.value);
      } else {
        const skill = skills[i]!;
        console.warn(
          `skills/list omits unreadable skill ${JSON.stringify(skill.name)}: ${redactSensitiveFields(errorMessage(result.reason))}`,
        );
      }
    }
    return entriesOut;
  };

  const getCatalogEntry = async (
    loadStore: SkillStoreLoader,
    uriOrName: string,
    scopes?: readonly string[],
    scopeMatcher?: McpScopeMatcher,
    auth?: McpAuthContext,
    onAudit?: SkillRegisterContext['onAudit'],
    tenantId?: string,
    context?: SkillRegisterContext,
  ): Promise<SkillCatalogEntry> => {
    const name = resolveSkillNameParam(uriOrName);
    if (!SKILL_NAME_PATTERN.test(name)) {
      throw skillError(`Invalid skill name ${JSON.stringify(name)}`);
    }
    const store = await loadStore();
    const skill = store.byName.get(name);
    if (!skill) {
      throw skillError(`Unknown skill ${JSON.stringify(name)}`);
    }
    const missing = missingSkillScopes(skill, scopes, scopeMatcher, auth);
    if (missing.length > 0) {
      await auditSkillScopeRefusal(onAudit, 'skills/get', name, missing, scopes, auth, tenantId);
      throw skillError(`Unknown skill ${JSON.stringify(name)}`);
    }
    return buildCatalogEntry(skill, context);
  };

  const warnedIneligible = new Set<string>();
  const warnIneligible = (name: string, error: unknown): void => {
    if (warnedIneligible.has(name)) return;
    warnedIneligible.add(name);
    console.warn(`skills/list omits an ineligible skill: ${error instanceof Error ? error.message : String(error)}`);
  };

  const listResources = async (
    loadStore: SkillStoreLoader,
    scopes?: readonly string[],
    scopeMatcher?: McpScopeMatcher,
    auth?: McpAuthContext,
  ): Promise<Resource[]> => {
    const store = await loadStore();
    const resources: Resource[] = [];
    for (const skill of store.list.filter((s) => isSkillAuthorized(s, scopes, scopeMatcher, auth))) {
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
          mimeType: await resolveSupportMimeType(skill, relative),
        });
      }
    }
    return resources;
  };

  const read = async (
    loadStore: SkillStoreLoader,
    uri: URL,
    variables?: Record<string, string>,
    scopes?: readonly string[],
    scopeMatcher?: McpScopeMatcher,
    auth?: McpAuthContext,
    onAudit?: SkillRegisterContext['onAudit'],
    tenantId?: string,
    context?: SkillRegisterContext,
  ): Promise<ReadResourceResult> => {
    const store = await loadStore();
    if (uri.toString() === SKILL_INDEX_URI) {
      return textResult(SKILL_INDEX_URI, indexForScopes(scopes, scopeMatcher, auth, store.list), 'application/json');
    }
    let name = variables?.name ?? uri.host;
    let rawFile = variables?.file ?? uri.pathname.replace(/^\//, '');
    // The URI template captures only `<svc>` of a `<svc>/<name>` skill.
    const [second, ...rest] = rawFile.split('/');
    if (rest.length > 0 && store.byName.has(`${name}/${second}`)) {
      name = `${name}/${second}`;
      rawFile = rest.join('/');
    }
    assertSkillName(name);
    const skill = store.byName.get(name);
    if (!skill) throw new Error(`Unknown skill ${JSON.stringify(name)}`);

    const missing = missingSkillScopes(skill, scopes, scopeMatcher, auth);
    if (missing.length > 0) {
      await auditSkillScopeRefusal(onAudit, 'resources/read', name, missing, scopes, auth, tenantId);
      throw new Error(`Unknown skill ${JSON.stringify(name)}`);
    }

    const relative = resolveSkillSegments(rawFile).join('/');
    if (relative === SKILL_ENTRY_FILE) {
      const bytes = await readSkillEntryBytes(skill, context);
      await emitOnRead(skill, relative, uri.toString(), 'text/markdown', bytes.byteLength, context);
      return resourceResult(uri.toString(), bytes, 'text/markdown');
    }
    if (!isSupportPath(relative)) {
      throw new Error(`Skill resource ${JSON.stringify(relative)} must live under scripts/ or references/`);
    }
    const file = await readSkillFileBytes(skill, relative, context);
    if (!file) throw new Error(`Skill resource ${JSON.stringify(relative)} not found`);
    await emitOnRead(skill, relative, uri.toString(), file.mimeType, file.bytes.byteLength, context);
    return resourceResult(uri.toString(), file.bytes, file.mimeType);
  };

  return {
    skills: entries,
    index: (scopes?: readonly string[], scopeMatcher?: McpScopeMatcher) =>
      JSON.stringify(authorizedStaticSkills(scopes, scopeMatcher).map(toIndexEntry)),
    list: (scopes?: readonly string[], scopeMatcher?: McpScopeMatcher) =>
      listCatalog(() => resolveSkillStore({ scopes, scopeMatcher }), scopes, scopeMatcher, undefined, { scopes, scopeMatcher }),
    get: (uriOrName: string, scopes?: readonly string[], scopeMatcher?: McpScopeMatcher) =>
      getCatalogEntry(
        () => resolveSkillStore({ scopes, scopeMatcher }),
        uriOrName,
        scopes,
        scopeMatcher,
        undefined,
        undefined,
        undefined,
        { scopes, scopeMatcher },
      ),
    register(server: McpServer, context?: SkillRegisterContext): void {
      const resolveScopes = (extra?: ServerContext): readonly string[] | undefined =>
        context?.scopes ?? extra?.http?.authInfo?.scopes;
      const scopeMatcher = context?.scopeMatcher ?? defaultScopeMatcher;
      const auth = context?.auth;
      const onAudit = context?.onAudit;
      const tenantId = context?.tenantId;

      let cachedStorePromise: Promise<{ list: LoadedSkill[]; byName: Map<string, LoadedSkill> }> | undefined;
      const loadStore: SkillStoreLoader = () => {
        if (!cachedStorePromise) {
          cachedStorePromise = resolveSkillStore(context).catch((error) => {
            cachedStorePromise = undefined;
            throw error;
          });
        }
        return cachedStorePromise;
      };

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
        async (_uri, extra) => {
          const store = await loadStore();
          return textResult(
            SKILL_INDEX_URI,
            indexForScopes(resolveScopes(extra), scopeMatcher, auth, store.list),
            'application/json',
          );
        },
      );

      const template = new ResourceTemplate('skill://{name}/{+file}', {
        list: async (extra) => ({ resources: await listResources(loadStore, resolveScopes(extra), scopeMatcher, auth) }),
      });

      server.registerResource(
        'skill',
        template,
        {
          title: 'Skill',
          description: 'Skill body and supporting scripts/references (SEP-2640).',
        },
        async (uri, variables, extra) =>
          read(
            loadStore,
            uri,
            variables as Record<string, string>,
            resolveScopes(extra),
            scopeMatcher,
            auth,
            onAudit,
            tenantId,
            context,
          ),
      );

      // Wire methods return the SEP-2640 Final shape. Skills that cannot be served
      // conformantly (no/invalid frontmatter, name mismatch) are left out of the
      // listing (a partial listing is allowed) and rejected by skills/get.
      server.server.setRequestHandler('skills/list', { params: SkillsListParamsSchema }, async (_rpc, extra) => {
        const skills: SkillWireEntry[] = [];
        for (const entry of await listCatalog(loadStore, resolveScopes(extra), scopeMatcher, auth, context)) {
          try {
            skills.push(toSkillWireEntry(entry));
          } catch (error) {
            warnIneligible(entry.name, error);
          }
        }
        return { resultType: 'complete' as const, skills };
      });

      server.server.setRequestHandler('skills/get', { params: SkillsGetParamsSchema }, async (rpc, extra) => {
        const target = rpc.uri ?? rpc.name;
        if (!target) {
          throw skillError('Missing required parameter: uri');
        }
        const entry = await getCatalogEntry(
          loadStore,
          target,
          resolveScopes(extra),
          scopeMatcher,
          auth,
          onAudit,
          tenantId,
          context,
        );
        try {
          return { resultType: 'complete' as const, skill: toSkillWireEntry(entry) };
        } catch (error) {
          throw skillError(error instanceof Error ? error.message : String(error));
        }
      });
    },
  };
}
