// @vitest-environment jsdom
/**
 * core-976: `AssistantPage` against the real assistant routes of core-975, a real
 * database and a local fake model.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAssistantEntryRoutes } from '../../src/agent/assistantEntryRoutes.js';
import { createAssistantRoutes } from '../../src/agent/assistantRoutes.js';
import { defineModelRoles } from '../../src/ai/index.js';
import type { ChatModel, ChatToolCall } from '../../src/agent/types.js';
import { createActor } from '../../src/auth/index.js';
import { ConfigManager, createDbConfigStore, defineSettings } from '../../src/config/index.js';
import { createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';
import { AssistantPage } from '../../src/ui/assistant-page.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

const schema = defineSettings({
  'search.limit': { type: 'int', default: 20, description: 'Maximum search results per query.' },
  'site.title': { type: 'string', default: 'Agent Fabric', description: 'Display title.' },
});

interface Reply {
  content: string;
  toolCalls?: ChatToolCall[];
}

/** A local fake model: the agent calls it over HTTP, never a real model. */
async function startFakeModel(replies: Reply[]) {
  let calls = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(replies[Math.min(calls++, replies.length - 1)]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  return { url, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const nodeFetch = globalThis.fetch;

function fakeChatModel(url: string): ChatModel {
  return {
    model: 'fake-model',
    async complete() {
      const reply = (await (await nodeFetch(url, { method: 'POST', body: '{}' })).json()) as Reply;
      return {
        model: 'fake-model',
        content: reply.content,
        toolCalls: reply.toolCalls ?? [],
        finishReason: reply.toolCalls ? 'tool_calls' : 'stop',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    },
  } as ChatModel;
}

const propose = (after: string): Reply[] => [
  {
    content: '',
    toolCalls: [
      {
        id: 'call-1',
        name: 'propose_config_diff',
        arguments: JSON.stringify({ summary: 'Raise the limit', diffs: [{ key: 'search.limit', after }] }),
      },
    ],
  },
  { content: 'I propose a higher limit.' },
];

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

const button = (scope: Element, label: string): HTMLButtonElement | undefined =>
  Array.from(scope.querySelectorAll('button')).find((item) => item.textContent === label);

async function ask(container: HTMLElement, text: string): Promise<void> {
  const box = await waitFor(() => container.querySelector('textarea'));
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button(container, 'Send')!.click());
}

async function click(scope: Element, label: string): Promise<void> {
  await act(async () => button(scope, label)!.click());
}

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`AssistantPage (${backend})`, () => {
    let db: DbClient;
    let pg: PgTestSchema | undefined;
    let manager: ConfigManager;
    let now: Date;
    let role: string;
    let closeModel: (() => Promise<void>) | undefined;

    beforeEach(async () => {
      if (backend === 'postgres') {
        pg = await createPgTestSchema(getTestDatabaseUrl()!, 'af_assistant_ui');
        db = await pg.createClient({ env: {} });
      } else {
        db = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
      }
      await runAdvisoryMigrations(db);
      manager = new ConfigManager({ store: createDbConfigStore(db), schema, env: {} });
      await manager.load();
      now = new Date();
      role = 'admin';
    });

    afterEach(async () => {
      for (const { root, container } of roots.splice(0)) {
        act(() => root.unmount());
        container.remove();
      }
      vi.unstubAllGlobals();
      await closeModel?.();
      closeModel = undefined;
      if (pg) await pg.drop();
      else await db.close();
    });

    async function serve(replies: Reply[], configured = true): Promise<void> {
      const model = await startFakeModel(replies);
      closeModel = model.close;
      const roles = defineModelRoles('svc', { env: configured ? { AF_SVC_ROLE_AGENT: 'fake::fake-model' } : {} });
      const route = createAssistantRoutes({
        db,
        schema,
        manager,
        env: {},
        modelRoles: {
          getSlot: () => ({ enabled: false, targets: [], failOpen: false }), resolveReranker: () => undefined,
          resolveRole: (key: string) =>
            roles.resolveRole(key as 'agent', { createModel: () => fakeChatModel(model.url) }),
        },
        authorize: () => createActor({ subject: 'admin-1', roles: [role] }),
        audit: () => undefined,
        csrf: false,
        now: () => now,
      });
      vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
        if (input === '/api/auth/session') {
          return Response.json({ authenticated: true, user: { displayName: 'Ada', role } });
        }
        // jsdom's AbortSignal is not the one of Node's Request.
        const { signal: _signal, ...rest } = init;
        return route(new Request(`http://svc.test${input}`, rest));
      });
    }

    const card = (container: HTMLElement) => container.querySelector('[data-proposal]');

    it('streams the answer of the assistant', async () => {
      await serve([{ content: 'search.limit caps the results.' }]);
      const page = mount(<AssistantPage />);
      await ask(page, 'What is search.limit?');
      await waitFor(() => page.textContent?.includes('search.limit caps the results.'));
      expect(card(page)).toBeNull();
    });

    it('shows a proposal as a card and applies it', async () => {
      await serve(propose('50'));
      const page = mount(<AssistantPage />);
      await ask(page, 'Raise the limit');
      const proposal = await waitFor(() => card(page));
      expect(proposal.textContent).toContain('search.limit');
      expect(proposal.querySelector('[data-diff-before]')?.textContent).toBe('20');
      expect(proposal.querySelector('[data-diff-after]')?.textContent).toBe('50');
      await click(proposal, 'Apply');
      await waitFor(() => proposal.getAttribute('data-state') === 'applied');
      expect(proposal.textContent).toContain('Applied.');
      expect(button(proposal, 'Apply')).toBeUndefined();
      await manager.load();
      expect(manager.get('search.limit')).toBe('50');
    });

    it('rejects a card without changing the setting', async () => {
      await serve(propose('50'));
      const page = mount(<AssistantPage />);
      await ask(page, 'Raise the limit');
      const proposal = await waitFor(() => card(page));
      await click(proposal, 'Reject');
      await waitFor(() => proposal.getAttribute('data-state') === 'rejected');
      expect(proposal.textContent).toContain('Rejected.');
      await manager.load();
      expect(manager.get('search.limit')).toBe('20');
    });

    it('says that a proposal has expired and changes nothing', async () => {
      await serve(propose('50'));
      const page = mount(<AssistantPage />);
      await ask(page, 'Raise the limit');
      const proposal = await waitFor(() => card(page));
      now = new Date(now.getTime() + 16 * 60 * 1000);
      await click(proposal, 'Apply');
      await waitFor(() => proposal.getAttribute('data-state') === 'expired');
      expect(proposal.textContent).toContain('Expired. Nothing was changed.');
      expect(button(proposal, 'Apply')).toBeUndefined();
      await manager.load();
      expect(manager.get('search.limit')).toBe('20');
    });

    it('says why a proposal could not be applied when the setting changed meanwhile', async () => {
      await serve(propose('50'));
      const page = mount(<AssistantPage />);
      await ask(page, 'Raise the limit');
      const proposal = await waitFor(() => card(page));
      await manager.set('search.limit', '30');
      await click(proposal, 'Apply');
      await waitFor(() => proposal.getAttribute('data-state') === 'failed');
      expect(proposal.textContent).toContain('changed since this proposal');
      expect(manager.get('search.limit')).toBe('30');
    });

    it('says that no model is set and links to Settings > Models', async () => {
      await serve([{ content: 'unused' }], false);
      const page = mount(<AssistantPage />);
      await ask(page, 'Hello');
      const notice = await waitFor(() => page.querySelector('[data-no-model]'));
      expect(notice.textContent).toContain('No model is set');
      expect(notice.querySelector('a')?.getAttribute('href')).toBe('/settings?section=models');
    });

    it('offers the chat to a signed-in person who is not an admin', async () => {
      role = 'user';
      await serve([{ content: 'unused' }]);
      const page = mount(<AssistantPage />);
      await waitFor(() => page.querySelector('textarea'));
    });

    it('offers no chat without a session', async () => {
      vi.stubGlobal('fetch', async () => Response.json({ authenticated: false }));
      const page = mount(<AssistantPage />);
      await waitFor(() => page.textContent?.includes('Sign in'));
      expect(page.querySelector('textarea')).toBeNull();
    });

    /** The one entry in front of both agents, with a data tool that deletes. */
    async function serveEntry(deleted: string[]): Promise<void> {
      const model = await startFakeModel([
        { content: '', toolCalls: [{ id: 'c1', name: 'delete_page', arguments: '{"id":"p1"}' }] },
        { content: 'Waiting for you.' },
      ]);
      closeModel = model.close;
      const shared = {
        db,
        modelRoles: { resolveRole: () => fakeChatModel(model.url), getSlot: () => ({ enabled: false, targets: [], failOpen: false }), resolveReranker: () => undefined },
        authorize: () => createActor({ subject: 'u1', roles: ['user'], scopes: ['svc:data:read', 'svc:data:delete'] }),
        audit: () => undefined,
        csrf: false as const,
        now: () => now,
      };
      const route = createAssistantEntryRoutes({
        settings: { ...shared, schema, manager, env: {}, service: 'svc' },
        data: {
          ...shared,
          service: 'svc',
          tools: [
            {
              name: 'delete_page',
              description: 'Delete a page',
              right: 'svc:data:delete',
              inputSchema: z.object({ id: z.string() }),
              execute: (args) => void deleted.push((args as { id: string }).id),
            },
          ],
        },
      });
      vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
        if (input === '/api/auth/session') {
          return Response.json({ authenticated: true, user: { displayName: 'Uma', role: 'user' } });
        }
        const { signal: _signal, ...rest } = init;
        return route(new Request(`http://svc.test${input}`, rest));
      });
    }

    async function pendingDelete(deleted: string[]): Promise<Element> {
      await serveEntry(deleted);
      const page = mount(<AssistantPage />);
      await ask(page, 'Delete page p1');
      const pending = await waitFor(() => page.querySelector('[data-pending-action]'));
      expect(pending.textContent).toContain('delete_page');
      expect(pending.textContent).toContain('p1');
      expect(deleted).toEqual([]);
      return pending;
    }

    const toolLine = (pending: Element): Element =>
      pending.closest('[data-component="assistant-chat"]')!.querySelector('[aria-label="Tool activity"] li')!;

    it('shows that a pending delete waits for confirmation, not that it went well', async () => {
      const pending = await pendingDelete([]);
      const line = toolLine(pending);
      expect(line.textContent).toBe('delete_page — waiting for confirmation');
      expect(line.getAttribute('data-tool-status')).toBe('pending');
    });

    for (const [decision, state, text] of [
      ['Confirm', 'applied', 'delete_page — ok'],
      ['Reject', 'rejected', 'delete_page — rejected, not run'],
    ] as const) {
      it(`stops showing the wait after ${decision}`, async () => {
        const pending = await pendingDelete([]);
        await click(pending, decision);
        await waitFor(() => pending.getAttribute('data-state') === state);
        await waitFor(() => toolLine(pending).textContent === text);
      });
    }

    it('runs a pending delete when its card is confirmed', async () => {
      const deleted: string[] = [];
      const pending = await pendingDelete(deleted);
      await click(pending, 'Confirm');
      await waitFor(() => pending.getAttribute('data-state') === 'applied');
      expect(deleted).toEqual(['p1']);
      expect(button(pending, 'Confirm')).toBeUndefined();
    });

    it('runs nothing when the card of a pending delete is rejected', async () => {
      const deleted: string[] = [];
      const pending = await pendingDelete(deleted);
      await click(pending, 'Reject');
      await waitFor(() => pending.getAttribute('data-state') === 'rejected');
      expect(deleted).toEqual([]);
      expect(button(pending, 'Reject')).toBeUndefined();
    });

    it('says that a pending delete has expired', async () => {
      const deleted: string[] = [];
      const pending = await pendingDelete(deleted);
      now = new Date(now.getTime() + 16 * 60 * 1000);
      await click(pending, 'Confirm');
      await waitFor(() => pending.getAttribute('data-state') === 'expired');
      expect(deleted).toEqual([]);
    });

    it('fits a 390 px screen: long values wrap and nothing has a fixed width', async () => {
      window.innerWidth = 390;
      const long = 'x'.repeat(300);
      await serve([
        {
          content: '',
          toolCalls: [
            {
              id: 'call-1',
              name: 'propose_config_diff',
              arguments: JSON.stringify({ diffs: [{ key: 'site.title', after: long }] }),
            },
          ],
        },
        { content: 'Done.' },
      ]);
      const page = mount(<AssistantPage />);
      await ask(page, 'Rename');
      const proposal = await waitFor(() => card(page));
      const value = proposal.querySelector('[data-diff-after]')!;
      expect(value.className).toContain('break-all');
      expect(value.className).toContain('min-w-0');
      for (const element of page.querySelectorAll('[class]')) {
        expect(element.getAttribute('class')).not.toMatch(/(^|\s)(min-)?w-\[\d{3,}px\]/);
      }
    });
  });
}
