import { describe, expect, it, vi } from 'vitest';
import { formatPageTitle, pageMetadata, serviceMetadata } from '@agent-fabric/core/icons';

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: () => undefined,
    getAll: () => [],
  })),
}));

vi.mock('next/font/google', () => ({
  Montserrat: () => ({ variable: '--font-montserrat' }),
}));

vi.mock('next/navigation', () => ({
  notFound: vi.fn(),
  usePathname: () => '/',
}));

vi.mock('next/navigation.js', () => ({
  usePathname: () => '/',
}));

vi.mock('@/lib/server', () => ({
  config: {
    service: 'af-template',
    version: '0.2.1',
    publicUrl: 'http://localhost:3000',
    dbBackend: 'sqlite',
    isProduction: false,
  },
}));

import { metadata as layoutMetadata } from '../src/app/layout';
import * as homePage from '../src/app/page';
import { metadata as settingsMetadata } from '../src/app/settings/page';
import { metadata as usersMetadata } from '../src/app/users/page';
import { metadata as statesMetadata } from '../src/app/states/page';
import { metadata as assistantMetadata } from '../src/app/assistant/page';
import { metadata as loginMetadata } from '../src/app/login/page';

function resolveTitle(templateObj: { default: string; template: string }, pageTitle?: string): string {
  if (!pageTitle) return templateObj.default;
  return templateObj.template.replace('%s', pageTitle);
}

describe('template canonical page titles', () => {
  it('uses serviceMetadata title template on root layout and renders <service> on start page', () => {
    expect(layoutMetadata).toEqual(
      serviceMetadata('af-template', { description: 'Agent Fabric service' }),
    );
    expect(layoutMetadata.title).toEqual({
      default: 'af-template',
      template: '%s - af-template',
    });
    expect('metadata' in homePage).toBe(false);
    expect(
      resolveTitle(layoutMetadata.title as { default: string; template: string }),
    ).toBe(formatPageTitle('af-template'));
  });

  it('uses pageMetadata on every sub-page so Next.js renders "<Page> - <service>"', () => {
    const templateObj = layoutMetadata.title as { default: string; template: string };
    const cases: Array<[unknown, string]> = [
      [settingsMetadata, 'Settings'],
      [usersMetadata, 'Users'],
      [statesMetadata, 'States'],
      [assistantMetadata, 'Assistant'],
      [loginMetadata, 'Sign In'],
    ];

    for (const [meta, pageName] of cases) {
      expect(meta).toEqual(pageMetadata(pageName));
      expect(resolveTitle(templateObj, (meta as { title: string }).title)).toBe(
        `${pageName} - af-template`,
      );
    }
  });
});
