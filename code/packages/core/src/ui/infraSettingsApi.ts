'use client';

import type { InfraStatus, InfraTarget, InfraTestResult } from '../config/infraSettingsRoutes.js';
import { readApiError } from './read-api-error.js';

export type { InfraTarget, InfraTestResult } from '../config/infraSettingsRoutes.js';

export interface InfraSettingsSnapshot {
  config: Record<string, unknown>;
  status?: InfraStatus;
  locked?: boolean;
  restartRequired?: boolean;
  /** Sections the server keeps to itself (`database` in production). */
  hidden?: string[];
  /** Sections that are shown and tested but not saved. */
  readOnly?: string[];
  /** What the server keeps on local disk in production, and how to change that. */
  warnings?: string[];
}

export interface InfraSettingsApi {
  get(): Promise<InfraSettingsSnapshot>;
  update(patch: Record<string, unknown>): Promise<InfraSettingsSnapshot>;
  test(target: InfraTarget, config?: Record<string, unknown>): Promise<InfraTestResult>;
}

export function infraSettingsApi(basePath = '/api/infra-settings'): InfraSettingsApi {
  const base = basePath.replace(/\/+$/, '');
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${base}${path}`, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const detail = await response.clone().json().catch(() => null) as { error?: unknown } | null;
      throw Object.assign(new Error(await readApiError(response)), { code: detail?.error });
    }
    return await response.json() as T;
  }
  return {
    get: () => request('GET', ''),
    update: (patch) => request('PATCH', '', patch),
    test: (target, config) => request('POST', '/test', { target, ...(config === undefined ? {} : { config }) }),
  };
}
