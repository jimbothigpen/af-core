import { readFileSync } from 'node:fs';
import path from 'node:path';
import corePackageJson from '../../package.json' with { type: 'json' };

export interface VersionInfo {
  version: string;
  build: string;
  commit: string;
}

export interface ResolveVersionOptions {
  /** Environment variables to inspect; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Working directory used to locate `package.json`; defaults to `process.cwd()`. */
  cwd?: string;
  /** Explicit path to `package.json`; overrides `cwd`. */
  packageJsonPath?: string;
}

interface PackageMetadata {
  version?: unknown;
  build?: unknown;
  buildId?: unknown;
  commit?: unknown;
  gitCommit?: unknown;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readPackageMetadata(packageJsonPath: string): PackageMetadata | undefined {
  try {
    const raw = readFileSync(packageJsonPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as PackageMetadata;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Version of `@agent-fabric/core` itself, resolved from its `package.json`. */
export const CORE_VERSION: string = nonEmptyString(corePackageJson?.version) ?? 'unknown';

/**
 * Resolves service `version`, `build`, and `commit` from environment variables
 * (`SERVICE_VERSION`, `BUILD_ID`, `GIT_COMMIT`), falling back to `package.json`,
 * and then `'unknown'`.
 */
export function resolveVersion(options: ResolveVersionOptions = {}): VersionInfo {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const packageJsonPath = options.packageJsonPath ?? path.join(cwd, 'package.json');

  const envVersion = nonEmptyString(env.SERVICE_VERSION);
  const envBuild = nonEmptyString(env.BUILD_ID);
  const envCommit = nonEmptyString(env.GIT_COMMIT);

  const pkg =
    envVersion === undefined || envBuild === undefined || envCommit === undefined
      ? readPackageMetadata(packageJsonPath)
      : undefined;

  return {
    version: envVersion ?? nonEmptyString(pkg?.version) ?? 'unknown',
    build: envBuild ?? nonEmptyString(pkg?.build) ?? nonEmptyString(pkg?.buildId) ?? 'unknown',
    commit: envCommit ?? nonEmptyString(pkg?.commit) ?? nonEmptyString(pkg?.gitCommit) ?? 'unknown',
  };
}
