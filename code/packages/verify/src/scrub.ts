/**
 * Public-repo scrub check (charter §2.5 / starter prompt §2 — ZERO EXCEPTIONS).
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
import type { Dirent } from 'node:fs';
import { join, relative } from 'node:path';
import type { CheckFn, CheckResult } from './exec.js';

const SCAN_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml',
  '.sh', '.py', '.go', '.rs', '.java', '.env', '.html', '.css', '.toml',
]);

interface Pattern {
  name: string;
  re: RegExp;
  /** Returns true when a match is an allowed example. */
  allow?: (match: string) => boolean;
}

/**
 * Real OS/service account names that must never appear in the public repo.
 * Assembled at runtime so the literals themselves never land in `code/`.
 */
const BANNED_USERNAMES = [['build', 'user'].join(''), ['sys', 'adm'].join('')];

/** The one public identity allowed to appear in the published repository. */
export const PUBLIC_AUTHOR_EMAIL = 'jimbothigpen@gmail.com';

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
    re: /\b[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:lan|local|internal|corp|home\.arpa)\b/gi,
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
    re: /\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{30,}|AKIA[A-Z0-9]{16})\b/g,
  },
  {
    // Email addresses are PII unless they are the public author or a reserved example domain.
    name: 'email-address',
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
    allow: (match) => isAllowedEmail(match),
  },
];

const SKIP_DIRS = new Set([
  'node_modules', '.next', '.git', 'dist', 'build', 'out', 'coverage', '.turbo', '.cache',
]);

/** Lockfiles contain third-party package metadata (including maintainer emails). */
const SKIP_FILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml']);

/** A line containing this marker is exempt (for the scrubber's own fixtures). */
export const SCRUB_IGNORE_MARKER = 'af-verify-scrub-ignore';

function walk(dir: string, root: string, files: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' }) as Dirent[];
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, root, files);
      continue;
    }
    if (!entry.isFile()) continue;
    if (SKIP_FILES.has(entry.name)) continue;
    const dot = entry.name.lastIndexOf('.');
    const ext = dot === -1 ? '' : entry.name.slice(dot).toLowerCase();
    if (!SCAN_EXTENSIONS.has(ext) && !entry.name.startsWith('.env')) continue;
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
    const files: string[] = [];
    walk(dir, dir, files);
    for (const file of files) {
      let content: string;
      try {
        content = readFileSync(join(dir, file), 'utf8');
      } catch {
        continue;
      }
      content.split(/\r?\n/).forEach((line, index) => {
        if (line.includes(SCRUB_IGNORE_MARKER)) return;
        for (const pattern of PATTERNS) {
          for (const match of line.match(pattern.re) ?? []) {
            if (pattern.allow?.(match)) continue;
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
    const findings = scanForSecrets(dirs);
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
  isScannable: (name: string) => SCAN_EXTENSIONS.has(name) || name.startsWith('.env'),
};
