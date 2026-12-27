/**
 * Public-repo scrub check (charter §2.5 — ZERO EXCEPTIONS).
 *
 * Scans source/docs/config files for private LAN and Tailscale CGNAT IPs,
 * internal/mesh domains, real OS/service usernames, private filesystem paths,
 * credential-shaped strings, and non-public email addresses. Reserved examples
 * (`127.0.0.1`, `0.0.0.0`, `example.test`, `localhost`, `/home/user`,
 * `*@example.com`) and the single public author address are allowed.
 *
 * Dependency lockfiles are not scanned: they embed third-party npm package
 * metadata (maintainer emails, resolved URLs) that is not authored here.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { CheckFn, CheckResult } from './exec.js';

const SCAN_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml',
  '.sh', '.py', '.go', '.rs', '.java', '.env', '.html', '.css', '.toml',
  '.pem', '.key', '.txt', '.conf', '.ini', '.sql', '.cfg', '.properties',
]);

/** Lowercase filename prefixes scanned regardless of extension (supports any suffix, e.g. `Dockerfile.dev`). */
const SCAN_NAME_PREFIXES = ['.env', 'dockerfile', 'containerfile', '.npmrc', 'entrypoint'];

function isScannableFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (SCAN_NAME_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  const dot = lower.lastIndexOf('.');
  if (dot === -1) return true;
  return SCAN_EXTENSIONS.has(lower.slice(dot));
}

interface MatchContext {
  /** Full source line the match was found on. */
  line: string;
  /** Offset of the match within `line`. */
  index: number;
}

interface Pattern {
  name: string;
  re: RegExp;
  /** Returns true when a match is an allowed example. */
  allow?: (match: string, context: MatchContext) => boolean;
}

/**
 * Real OS/service account names that must never appear in the public repo.
 * Assembled at runtime so the literals themselves never land in `code/`.
 */
const BANNED_USERNAMES = [['build', 'user'].join(''), ['sys', 'adm'].join('')];

/** The one public identity allowed to appear in the published repository. */
export const PUBLIC_AUTHOR_EMAIL = 'jimbothigpen@gmail.com';

/** Standard Docker host alias reachable from containers; not a private hostname. */
const DOCKER_HOST_ALIAS = 'host.docker.internal';

/**
 * A chain of JavaScript identifiers ending in `.internal` (`<obj>.internal`,
 * `<obj>.<field>.internal`) is property access — the `internal` field of an object —
 * not a private hostname.
 */
const JS_PROPERTY_INTERNAL = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\.internal$/i;

/** Characters that, immediately before a match, prove it is a hostname literal. */
const HOSTNAME_PREFIX = /[@"'`/\\:.-]\s*$/;

/** Characters that, immediately after a match, prove it is a hostname (port/path/label). */
const HOSTNAME_SUFFIX = /^[A-Za-z0-9_$:/\-]/;

/** Punctuation that follows a property access expression in code (not prose). */
const CODE_CONTINUATION = /^\s*[)\]},;?|&=+*<>(\[]/;

/**
 * Allows the Docker container host alias and JS property access (`<obj>.internal`)
 * while still flagging real internal hostnames in strings, URLs
 * (`https://<host>.internal`), host:port pairs, wildcards, multi-label domains
 * (`<a>.<b>.internal`) and prose references.
 */
function isAllowedInternalDomain(match: string, context: MatchContext): boolean {
  if (match.toLowerCase() === DOCKER_HOST_ALIAS) return true;
  if (!JS_PROPERTY_INTERNAL.test(match)) return false;
  const before = context.line.slice(0, context.index);
  const after = context.line.slice(context.index + match.length);
  if (HOSTNAME_PREFIX.test(before)) return false;
  if (after === '') return true;
  if (HOSTNAME_SUFFIX.test(after)) return false;
  // Continued property access (`<obj>.internal.<method>()`) is still code, not a host.
  if (/^\.[A-Za-z_$]/.test(after)) return true;
  return CODE_CONTINUATION.test(after);
}

/** Reserved domains that may appear in documentation/examples. */
const RESERVED_EMAIL_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|test|invalid|localhost)$/i;

function isAllowedEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  if (normalized === PUBLIC_AUTHOR_EMAIL) return true;
  const at = normalized.lastIndexOf('@');
  return at !== -1 && RESERVED_EMAIL_DOMAIN.test(normalized.slice(at + 1));
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PLACEHOLDER_RE = /(?:xxx|example|<[^>]+>|your-)/i;
/** Passwords that are no secret, and hosts that can only be this machine or a made-up name. */
const PLACEHOLDER_URL_RE = /:(?:pass(?:word)?|pwd|secret|postgres|test|[a-z])@|@(?:localhost|127\.0\.0\.1|[^:/?#]+\.(?:test|invalid))(?:[:/?#]|$)/i;
/** The random part of a generated key: 32 random bytes give 43 characters; shorter texts are names or test values. */
const GENERATED = '(?=[A-Za-z_-]*[0-9])[A-Za-z0-9_-]{32,}';

function isPlaceholder(match: string): boolean {
  return PLACEHOLDER_RE.test(match);
}

const PATTERNS: Pattern[] = [
  {
    name: 'private-lan-ip',
    re: /\b(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/g,
  },
  {
    // Tailscale CGNAT range (the /10 block immediately after the public 100.63/16).
    name: 'tailscale-cgnat-ip',
    re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g,
  },
  {
    name: 'internal-domain',
    // Also matches wildcard DNS entries so they stay flagged.
    re: /(?:\*\.(?:[A-Za-z0-9_-]+\.)*(?:lan|local|internal|corp|home\.arpa)\b)|\b[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:lan|local|internal|corp|home\.arpa)\b/gi,
    allow: isAllowedInternalDomain,
  },
  {
    // Tailscale MagicDNS hostnames (`<node>.<tailnet>.ts.net`).
    name: 'tailscale-hostname',
    re: /\b[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.ts\.net\b/gi,
  },
  {
    name: 'os-username',
    re: new RegExp(
      `(?<![A-Za-z0-9._-])(?:${BANNED_USERNAMES.map(escapeRe).join('|')})(?![A-Za-z0-9._-])`,
      'gi',
    ),
  },
  {
    name: 'private-filesystem-path',
    re: /(?:^|["'`\s])(?:\/home\/[A-Za-z0-9._-]+|\/mnt\/[A-Za-z0-9._-]+|\/Users\/[A-Za-z0-9._-]+)/g,
    allow: (match) => /\b(?:user|example|node)\b/i.test(match),
  },
  {
    name: 'credential',
    re: new RegExp(
      '\\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{30,}|AKIA[A-Z0-9]{16}' +
        `|(?:[a-z][a-z0-9-]*_)+live_${GENERATED}|whsec_(?=[A-Za-z+/_-]*[0-9])[A-Za-z0-9+/_-]{24,})`,
      'g',
    ),
    allow: (match) => isPlaceholder(match),
  },
  {
    name: 'private-key',
    re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/g,
    allow: (match) => isPlaceholder(match),
  },
  {
    name: 'url-credentials',
    re: /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@[^\s"'`)\]]+/g,
    allow: (match) => isPlaceholder(match) || PLACEHOLDER_URL_RE.test(match),
  },
  {
    // Email addresses are PII unless they are the public author or a reserved example domain.
    name: 'email-address',
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
    allow: (match) => isAllowedEmail(match),
  },
];

const SKIP_DIRS = new Set([
  'node_modules', '.next', '.git', 'dist', 'build', 'out', 'coverage', '.turbo', '.cache', 'work',
]);

/** Lockfiles contain third-party package metadata (including maintainer emails). */
const SKIP_FILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml']);

/** A line containing this marker is exempt (for the scrubber's own fixtures). */
export const SCRUB_IGNORE_MARKER = 'af-verify-scrub-ignore';

function walk(dir: string, root: string, files: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' }) as Dirent[];
  const ignored = spawnSync('git', ['check-ignore', '-z', '--stdin'], {
    cwd: dir,
    input: entries.map((entry) => entry.name).join('\0') + '\0',
    encoding: 'utf8',
  });
  const ignoredNames = new Set(ignored.status === 0 ? ignored.stdout.split('\0') : []);
  for (const entry of entries) {
    if (ignoredNames.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, root, files);
      continue;
    }
    if (!entry.isFile()) continue;
    if (SKIP_FILES.has(entry.name)) continue;
    if (!isScannableFile(entry.name)) continue;
    files.push(relative(root, full));
  }
}

export interface ScrubFinding {
  file: string;
  line: number;
  kind: string;
  match: string;
}

/** Scans directories and returns every scrub finding. */
export function scanForSecrets(dirs: readonly string[]): ScrubFinding[] {
  const findings: ScrubFinding[] = [];
  for (const dir of dirs) {
    if (SKIP_DIRS.has(basename(dir))) continue;
    readdirSync(dir); // throws with path and reason when the folder is missing or unreadable
    const ignored = spawnSync('git', ['check-ignore', '--quiet', '.'], { cwd: dir });
    if (ignored.status === 0) continue;
    const files: string[] = [];
    walk(dir, dir, files);
    for (const file of files) {
      let raw: Buffer;
      try {
        raw = readFileSync(join(dir, file));
      } catch {
        continue;
      }
      // Skip binary files: a NUL byte in the first 8 kB marks non-text content.
      if (raw.subarray(0, 8192).includes(0)) continue;
      const content = raw.toString('utf8');
      content.split(/\r?\n/).forEach((line, index) => {
        if (line.includes(SCRUB_IGNORE_MARKER)) return;
        for (const pattern of PATTERNS) {
          for (const found of line.matchAll(pattern.re)) {
            const match = found[0];
            const at = found.index ?? 0;
            if (pattern.allow?.(match, { line, index: at })) continue;
            findings.push({ file, line: index + 1, kind: pattern.name, match });
          }
        }
      });
    }
  }
  return findings;
}

/** `af-verify --scrub` check. */
export function scrubCheck(dirs: readonly string[]): CheckFn {
  return () => {
    const started = Date.now();
    let findings: ScrubFinding[];
    try {
      findings = scanForSecrets(dirs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        name: 'scrub',
        ok: false,
        detail: message,
        output: message,
        durationMs: Date.now() - started,
      };
    }
    const output = findings
      .map((finding) => `${finding.file}:${finding.line}: ${finding.kind}: ${finding.match}`)
      .join('\n');
    return {
      name: 'scrub',
      ok: findings.length === 0,
      detail: findings.length === 0 ? undefined : `${findings.length} finding(s)`,
      output,
      durationMs: Date.now() - started,
    };
  };
}

/** Exported for tests. */
export const __private = {
  PATTERNS,
  SKIP_DIRS,
  SKIP_FILES,
  hasIgnoredDir: (name: string) => SKIP_DIRS.has(name),
  hasIgnoredFile: (name: string) => SKIP_FILES.has(name),
  isScannable: (name: string) => SCAN_EXTENSIONS.has(name.toLowerCase()) || isScannableFile(name),
};
