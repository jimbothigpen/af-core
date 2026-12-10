/**
 * Consolidation adapter rule for `af-verify` (consolidation spec §6).
 *
 * After `@agent-fabric/core` owns a module, a service must not keep a full
 * private copy. A service file at an adapter path is allowed only when it is a
 * thin adapter: it carries the `af-verify-adapter` marker and imports
 * `@agent-fabric/core`. Anything else is a copy that will drift from core.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { CheckFn, CheckResult } from './exec.js';

/** Comment marker that declares a file an intentional core adapter. */
export const ADAPTER_MARKER = 'af-verify-adapter';

/** Core package the adapter must import. */
export const ADAPTER_PACKAGE = '@agent-fabric/core';

/** Exact files that must be adapters once core owns the module. */
export const ADAPTER_FILES: readonly string[] = [
  'src/lib/auth/oidc.ts',
  'src/lib/auth/session.ts',
  'src/lib/auth/apiKeys.ts',
  'src/lib/db/client.ts',
  'src/lib/config/secrets.ts',
  'src/lib/utils/urlSecurity.ts',
];

/**
 * Directory roots whose every file must be an adapter.
 *
 * `src/lib/models/providers/**` is Tier 3 (extracted in the `@agent-fabric/models`
 * 4.4 release), so it is intentionally excluded here; flip this on when the
 * provider layer moves out of core-adapter scope.
 */
export const ADAPTER_DIRS: readonly string[] = [];

export interface AdapterFinding {
  file: string;
  reason: string;
}

function isAdapter(content: string): boolean {
  return content.includes(ADAPTER_MARKER) && content.includes(ADAPTER_PACKAGE);
}

function collectDirFiles(dir: string, root: string, files: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) collectDirFiles(full, root, files);
    else files.push(relative(root, full));
  }
}

/**
 * Returns every adapter-path file in `dir` that is not a valid core adapter.
 *
 * Only the TypeScript source paths in the spec are considered; the check is a
 * no-op for repos that never had the module.
 */
export function findAdapterViolations(dir: string): AdapterFinding[] {
  const findings: AdapterFinding[] = [];
  const candidates: string[] = [];

  for (const rel of ADAPTER_FILES) {
    if (existsSync(join(dir, rel))) candidates.push(rel);
  }
  for (const rel of ADAPTER_DIRS) {
    const abs = join(dir, rel);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) continue;
    const files: string[] = [];
    collectDirFiles(abs, dir, files);
    candidates.push(...files);
  }

  for (const rel of candidates) {
    let content: string;
    try {
      content = readFileSync(join(dir, rel), 'utf8');
    } catch {
      continue;
    }
    if (isAdapter(content)) continue;
    findings.push({
      file: rel,
      reason: `not a core adapter: add the "${ADAPTER_MARKER}" marker and import ${ADAPTER_PACKAGE}, or delete the duplicated module`,
    });
  }
  return findings;
}

/** `af-verify --only adapters` check. */
export function adapterCheck(dir: string): CheckFn {
  return () => {
    const started = Date.now();
    const findings = findAdapterViolations(dir);
    const output = findings.map((finding) => `${finding.file}: ${finding.reason}`).join('\n');
    const result: CheckResult = {
      name: 'adapters',
      ok: findings.length === 0,
      detail: findings.length === 0 ? undefined : `${findings.length} non-adapter file(s)`,
      output,
      durationMs: Date.now() - started,
    };
    return result;
  };
}

/** Exported for tests. */
export const __private = { isAdapter, collectDirFiles };
