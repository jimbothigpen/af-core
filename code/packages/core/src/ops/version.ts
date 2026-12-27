import { readFileSync } from 'node:fs';
import path from 'node:path';
import corePackageJson from '../../package.json' with { type: 'json' };
import { getEnvOrFile } from '../config/env.js';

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
 * (`SERVICE_VERSION` or `BUILD_VERSION`, `BUILD_ID` or `BUILD_TAG`, `GIT_COMMIT`),
 * falling back to `package.json`, and then `'unknown'`.
 */
export function resolveVersion(options: ResolveVersionOptions = {}): VersionInfo {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const packageJsonPath = options.packageJsonPath ?? path.join(cwd, 'package.json');

  const read = (name: string): string | undefined => nonEmptyString(getEnvOrFile(name, env));
  const envVersion = read('SERVICE_VERSION') ?? read('BUILD_VERSION');
  const envBuild = read('BUILD_ID') ?? read('BUILD_TAG');
  const envCommit = read('GIT_COMMIT');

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
