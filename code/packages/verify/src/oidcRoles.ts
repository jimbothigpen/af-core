/**
 * `oidc-roles`: a service that signs users in with OpenID Connect declares how
 * provider groups become roles. Without a mapping every user gets the default
 * role, so administrators of the provider cannot change anything.
 */

import { readFileSync } from 'node:fs';
import { basename, extname, relative } from 'node:path';
import {
  collectFiles, composeMentions, ENV_EXAMPLE_RE, envExampleMentions, isComposeYaml,
  shortServiceName, SOURCE_EXTENSIONS, YAML_EXT_RE,
} from './contract.js';
import type { CheckFn, CheckResult } from './exec.js';

const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|e2e|fixtures)\/|\.(?:test|spec)\.\w+$/;

export interface OidcRoleFindings {
  /** File that shows the service signs users in with OIDC. */
  oidc?: string;
  /** File that declares the role mapping. */
  mapping?: string;
}

/** Reads the env examples, compose files and sources of a service. */
export function scanOidcRoles(dir: string): OidcRoleFindings {
  const found: OidcRoleFindings = {};
  const serviceShort = shortServiceName(dir, []);
  const files = collectFiles(dir, (name) =>
    ENV_EXAMPLE_RE.test(name) || YAML_EXT_RE.test(name) || SOURCE_EXTENSIONS.has(extname(name)));
  for (const path of files) {
    const file = relative(dir, path).replace(/\\/g, '/');
    if (TEST_PATH.test(file)) continue;
    const name = basename(path);
    const text = readFileSync(path, 'utf8');
    let usesOidc = false;
    let maps = false;
    if (ENV_EXAMPLE_RE.test(name) || YAML_EXT_RE.test(name)) {
      if (YAML_EXT_RE.test(name) && !isComposeYaml(text)) continue;
      const mentions = YAML_EXT_RE.test(name) ? composeMentions(text, serviceShort) : envExampleMentions(text);
      const names = new Set(mentions.map((mention) => mention.name.replace(/_FILE$/, '')));
      usesOidc = names.has('OIDC_ISSUER') || names.has('OIDC_CLIENT_ID');
      maps = names.has('OIDC_ROLE_MAPPING');
    } else {
      // Comments must not count as a declaration.
      const code = text.replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, '$1');
      // A key of an env table, or a call of core's sign-in handlers.
      usesOidc = /\bOIDC_(?:ISSUER|CLIENT_ID)(?:_FILE)?["']?\s*:|\bcreateOidc(?:Routes|Handlers)\s*\(/.test(code);
      // A key of an env table, or a mapping the service passes to sign-in itself.
      maps = /\bOIDC_ROLE_MAPPING(?:_FILE)?["']?\s*:|\broleMapping\s*:(?!\s*\{\s*\})/.test(code);
    }
    if (usesOidc) found.oidc ??= file;
    if (maps) found.mapping ??= file;
  }
  return found;
}

/** What `/api/ready` of the running service says about its role mapping. */
async function reportsMissingMapping(baseUrl: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/ready`, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await response.json()) as { checks?: { oidc_role_mapping?: { status?: unknown } } } | null;
    return body?.checks?.oidc_role_mapping?.status === 'error';
  } catch {
    // An unreachable service or a missing readiness address is the `http` check's finding.
    return false;
  }
}

export function oidcRolesCheck(dir: string, options: { baseUrl?: string } = {}): CheckFn {
  return async ({ timeoutMs }): Promise<CheckResult> => {
    const started = Date.now();
    const result = (ok: boolean, detail: string | undefined, output: string): CheckResult => ({
      name: 'oidc-roles', ok, detail, output, durationMs: Date.now() - started,
    });
    try {
      const failures: string[] = [];
      const { oidc, mapping } = scanOidcRoles(dir);
      if (oidc && !mapping) {
        failures.push(`FAIL ${oidc}: signs in with OIDC and declares no role mapping, so every user gets the default role; `
          + 'declare OIDC_ROLE_MAPPING in the env example or compose file, or pass access.roleMapping to sign-in');
      }
      if (options.baseUrl && await reportsMissingMapping(options.baseUrl, Math.min(timeoutMs, 10_000))) {
        failures.push('FAIL /api/ready: the running service has OIDC and no role mapping; set OIDC_ROLE_MAPPING');
      }
      return result(failures.length === 0, failures.length ? 'no OIDC role mapping' : undefined, failures.join('\n'));
    } catch (error) {
      return result(false, 'could not run', error instanceof Error ? error.message : String(error));
    }
  };
}
