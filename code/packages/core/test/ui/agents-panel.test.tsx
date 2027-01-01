// @vitest-environment jsdom
/** core-976: the "Agents" settings section against the real /api/agents routes and database. */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentDefinitionRoutes } from '../../src/agent/definitionRoutes.js';
import { SETTINGS_AGENT_DEFINITION } from '../../src/agent/settingsAgent.js';
import { createActor } from '../../src/auth/index.js';
import { ConfigManager, createDbConfigStore, defineSettings } from '../../src/config/index.js';
import { createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';
import { standardSettingsSections } from '../../src/ui/settings-page.js';
import { AgentsPanel } from '../../src/ui/agents-panel.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';
import { omittedParts } from './omitted-parts.js';

const roots: Array<{ root: Root; container: HTMLElement }> = [];

function mount(ui: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(ui));
  roots.push({ root, container });
  return container;
}

async function waitFor<T>(find: () => T | null | undefined | false): Promise<T> {
  for (let i = 0; i < 200; i += 1) {
    const found = find();
    if (found) return found;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error(`timed out; page shows: ${document.body.textContent}`);
}

const authentication = (isAdmin: boolean) => ({ localEnabled: true, oidcEnabled: false, isAdmin });

describe('standardSettingsSections: Agents', () => {
  it('has the section for admins without any code of the service', () => {
    const sections = standardSettingsSections({ ...omittedParts, agents: true, authentication: authentication(true) });
    expect(sections.map((section) => section.title)).toEqual(['Sign-in', 'Agents']);
  });

  it('leaves it out for others', () => {
    const sections = standardSettingsSections({ ...omittedParts, agents: true, authentication: authentication(false) });
    expect(sections.map((section) => section.id)).toEqual(['auth']);
  });

  it('has no Assistant section: the assistant has its own page', () => {
    const sections = standardSettingsSections({ ...omittedParts, agents: true, authentication: authentication(true) });
    expect(sections.map((section) => section.id)).not.toContain('assistant');
  });
});

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`AgentsPanel (${backend})`, () => {
    let db: DbClient;
    let pg: PgTestSchema | undefined;
    let manager: ConfigManager;

    beforeEach(async () => {
      if (backend === 'postgres') {
        pg = await createPgTestSchema(getTestDatabaseUrl()!, 'af_agents_ui');
        db = await pg.createClient({ env: {} });
      } else {
        db = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
      }
      await runAdvisoryMigrations(db);
      manager = new ConfigManager({ store: createDbConfigStore(db), schema: defineSettings({}), env: {} });
      const route = createAgentDefinitionRoutes({
        agents: [SETTINGS_AGENT_DEFINITION],
        settings: manager,
        authorize: () => createActor({ subject: 'admin-1', roles: ['admin'] }),
        csrf: false,
      });
      vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
        const { signal: _signal, ...rest } = init;
        return route(new Request(`http://svc.test${input}`, rest));
      });
    });

    afterEach(async () => {
      for (const { root, container } of roots.splice(0)) {
        act(() => root.unmount());
        container.remove();
      }
      vi.unstubAllGlobals();
      if (pg) await pg.drop();
      else await db.close();
    });

    const stored = async () => {
      await manager.load();
      const raw = manager.get('agent.builtin.settings');
      return raw === undefined ? undefined : (JSON.parse(raw) as Record<string, unknown>);
    };

    it('lists the agents with model role and "built-in"', async () => {
      const panel = mount(<AgentsPanel />);
      const agent = await waitFor(() => panel.querySelector('[data-agent="settings"]'));
      expect(agent.textContent).toContain('Settings');
      expect(agent.textContent).toContain('built-in');
      expect(agent.textContent).toContain('Model role: agent');
      expect(agent.querySelector('a')?.getAttribute('href')).toBe('/settings?section=models');
    });

    it('turns an agent off and saves additional instructions', async () => {
      const panel = mount(<AgentsPanel />);
      const agent = await waitFor(() => panel.querySelector('[data-agent="settings"]'));
      const toggle = agent.querySelector<HTMLElement>('[role="switch"]')!;
      await act(async () => toggle.click());
      await waitFor(() => toggle.getAttribute('aria-checked') === 'false');
      expect(await stored()).toMatchObject({ enabled: false });

      const box = agent.querySelector('textarea')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'Answer in German.');
        box.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const save = Array.from(agent.querySelectorAll('button')).find((item) => item.textContent === 'Save')!;
      await act(async () => save.click());
      await waitFor(() => agent.textContent?.includes('Saved.'));
      expect(await stored()).toEqual({ enabled: false, additionalInstructions: 'Answer in German.' });
    });
  });
}
