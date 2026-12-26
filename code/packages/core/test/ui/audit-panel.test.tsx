// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createAuditRoutes, type Actor } from '../../src/auth/index.js';
import { writeAudit } from '../../src/db/index.js';
import { temporaryDb } from '../../src/testing/index.js';
import {
  AuditPanel,
  auditApi,
  type AuditApi,
  type AuditListItem,
  type AuditListResult,
} from '../../src/ui/index.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactNode): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function findButton(root: ParentNode, text: string): HTMLButtonElement {
  const btn = Array.from(root.querySelectorAll('button')).find((el) => el.textContent?.trim() === text);
  if (!btn) throw new Error(`Button "${text}" not found`);
  return btn;
}

function queryButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll('button')).find((el) => el.textContent?.trim() === text);
}

function findInputByLabel(root: ParentNode, labelText: string): HTMLInputElement {
  const label = Array.from(root.querySelectorAll('label')).find((el) =>
    el.textContent?.trim().startsWith(labelText),
  );
  if (!label) throw new Error(`Label "${labelText}" not found`);
  const forId = label.getAttribute('for');
  if (!forId) throw new Error(`Label "${labelText}" has no htmlFor`);
  const input = root.querySelector(`#${CSS.escape(forId)}`);
  if (!(input instanceof HTMLInputElement)) {
    throw new Error(`Input for "${labelText}" not found`);
  }
  return input;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

const ITEM_1: AuditListItem = {
  id: 'audit-1',
  actor: 'alice',
  authMethod: 'session',
  resourceType: 'api_key',
  resourceId: 'key-1',
  action: 'api_key.create',
  summary: 'Created API key',
  detail: 'scope=read',
  tenantId: 'default',
  createdAt: '2026-12-26T15:00:00.000Z',
};

const ITEM_2: AuditListItem = {
  id: 'audit-2',
  actor: 'bob',
  authMethod: 'oidc',
  resourceType: 'user',
  resourceId: 'usr-2',
  action: 'user.update',
  summary: 'Updated user role',
  detail: null,
  tenantId: 'default',
  createdAt: '2026-12-26T14:30:00.000Z',
};

const ITEM_3: AuditListItem = {
  id: 'audit-3',
  actor: 'alice',
  authMethod: 'session',
  resourceType: 'settings',
  resourceId: 'cfg-1',
  action: 'settings.update',
  summary: 'Updated settings',
  detail: 'changed=1',
  tenantId: 'default',
  createdAt: '2026-12-26T14:00:00.000Z',
};

function makeApi(
  impl?: (query?: Parameters<AuditApi['list']>[0]) => Promise<AuditListResult>,
): AuditApi {
  return {
    list: vi.fn(
      impl ??
        (async () => ({
          items: [ITEM_1],
          nextCursor: null,
        })),
    ),
  };
}

describe('AuditPanel', () => {
  it('renders rows in DataTable with local time, full time title, and custom renderDetail', async () => {
    const api = makeApi(async () => ({
      items: [ITEM_1],
      nextCursor: null,
    }));

    const container = mount(
      <AuditPanel
        api={api}
        renderDetail={(item) => <span data-testid="custom-detail">{item.summary} ({item.detail})</span>}
      />,
    );
    await flushAsync();

    expect(api.list).toHaveBeenCalledTimes(1);
    const table = container.querySelector('[data-component="data-table"]');
    expect(table).not.toBeNull();

    const rows = container.querySelectorAll('tbody tr');
    expect(rows.length).toBe(1);
    expect(rows[0]?.textContent).toContain('alice');
    expect(rows[0]?.textContent).toContain('api_key.create');
    expect(rows[0]?.textContent).toContain('Created API key (scope=read)');

    const timeEl = container.querySelector('time');
    expect(timeEl).not.toBeNull();
    expect(timeEl?.getAttribute('dateTime')).toBe(ITEM_1.createdAt);
    const expectedDate = new Date(ITEM_1.createdAt);
    const fullTitle = timeEl?.getAttribute('title') ?? '';
    expect(fullTitle).toContain(ITEM_1.createdAt);
    expect(fullTitle).toContain(
      new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'long' }).format(expectedDate),
    );
  });

  it('load more appends the next page and hides when nextCursor is null', async () => {
    const api = makeApi(async (query) => {
      if (!query?.cursor) {
        return { items: [ITEM_1], nextCursor: 'cursor-1' };
      }
      return { items: [ITEM_2], nextCursor: null };
    });

    const container = mount(<AuditPanel api={api} />);
    await flushAsync();

    expect(container.querySelectorAll('tbody tr').length).toBe(1);
    expect(container.textContent).toContain('alice');

    const loadMoreBtn = findButton(container, 'Load more');
    await act(async () => {
      loadMoreBtn.click();
    });
    await flushAsync();

    expect(api.list).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor: 'cursor-1' }));
    const rows = container.querySelectorAll('tbody tr');
    expect(rows.length).toBe(2);
    expect(container.textContent).toContain('alice');
    expect(container.textContent).toContain('bob');
    expect(queryButton(container, 'Load more')).toBeUndefined();
  });

  it('filter resets the pages and drops the previous cursor', async () => {
    const api = makeApi(async (query) => {
      if (query?.actor === 'alice' && query?.action === 'settings.update') {
        return { items: [ITEM_3], nextCursor: null };
      }
      if (!query?.cursor) {
        return { items: [ITEM_1], nextCursor: 'cursor-1' };
      }
      return { items: [ITEM_2], nextCursor: null };
    });

    const container = mount(<AuditPanel api={api} />);
    await flushAsync();

    // Load page 2 first
    await act(async () => {
      findButton(container, 'Load more').click();
    });
    await flushAsync();
    expect(container.querySelectorAll('tbody tr').length).toBe(2);

    // Apply filters: actor, action, from, to
    const actorInput = findInputByLabel(container, 'Actor');
    const actionInput = findInputByLabel(container, 'Action');
    const fromInput = findInputByLabel(container, 'From');
    const toInput = findInputByLabel(container, 'To');

    act(() => {
      setInputValue(actorInput, 'alice');
      setInputValue(actionInput, 'settings.update');
      setInputValue(fromInput, '2026-12-26T10:00');
      setInputValue(toInput, '2026-12-26T18:00');
    });

    await act(async () => {
      findButton(container, 'Filter').click();
    });
    await flushAsync();

    const lastCall = vi.mocked(api.list).mock.calls.at(-1)?.[0];
    expect(lastCall?.cursor).toBeUndefined();
    expect(lastCall?.actor).toBe('alice');
    expect(lastCall?.action).toBe('settings.update');
    expect(lastCall?.from).toBe(new Date('2026-12-26T10:00').toISOString());
    expect(lastCall?.to).toBe(new Date('2026-12-26T18:00').toISOString());

    const rows = container.querySelectorAll('tbody tr');
    expect(rows.length).toBe(1);
    expect(rows[0]?.textContent).toContain('settings.update');
    expect(container.textContent).not.toContain('bob');
  });

  it('renders empty state when no audit entries are returned', async () => {
    const api = makeApi(async () => ({ items: [], nextCursor: null }));
    const container = mount(<AuditPanel api={api} />);
    await flushAsync();

    const empty = container.querySelector('[data-component="request-state"][data-state="empty"]');
    expect(empty).not.toBeNull();
    expect(container.querySelector('[data-component="data-table"]')).toBeNull();
  });

  it('renders error state on load failure and retries', async () => {
    let attempt = 0;
    const api = makeApi(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('Audit service unavailable');
      }
      return { items: [ITEM_1], nextCursor: null };
    });

    const container = mount(<AuditPanel api={api} />);
    await flushAsync();

    const errState = container.querySelector('[data-component="request-state"][data-state="error"]');
    expect(errState).not.toBeNull();
    expect(errState?.textContent).toContain('Audit service unavailable');

    await act(async () => {
      findButton(container, 'Retry').click();
    });
    await flushAsync();

    expect(container.querySelectorAll('tbody tr').length).toBe(1);
  });
});

describe('auditApi', () => {
  it('defaults to /api/audit and serializes query params', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ items: [ITEM_1], nextCursor: 'next-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = auditApi();
    const res = await api.list({
      cursor: 'c1',
      actor: 'alice',
      action: 'api_key.create',
      from: '2026-12-26T00:00:00.000Z',
      to: '2026-12-26T23:59:59.000Z',
    });

    expect(res.items).toEqual([ITEM_1]);
    expect(res.nextCursor).toBe('next-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url, 'http://localhost');
    expect(parsed.pathname).toBe('/api/audit');
    expect(parsed.searchParams.get('cursor')).toBe('c1');
    expect(parsed.searchParams.get('actor')).toBe('alice');
    expect(parsed.searchParams.get('action')).toBe('api_key.create');
    expect(parsed.searchParams.get('from')).toBe('2026-12-26T00:00:00.000Z');
    expect(parsed.searchParams.get('to')).toBe('2026-12-26T23:59:59.000Z');
    expect(init.credentials).toBe('same-origin');
  });

  it('throws readable error on non-OK response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: 'Forbidden' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = auditApi('/custom/audit/');
    await expect(api.list({})).rejects.toThrow('Forbidden');
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe('/custom/audit');
  });

  it('throws Unexpected reply from the audit list when response lacks items', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ));

    const container = mount(<AuditPanel api={auditApi()} />);
    await flushAsync();

    expect(container.textContent).toContain('Unexpected reply from the audit list');
  });

  it('shows Unexpected reply from the audit list when Load more returns missing items', async () => {
    const api = makeApi(async (query) => {
      if (!query?.cursor) return { items: [ITEM_1], nextCursor: 'c1' };
      return {} as AuditListResult;
    });
    const container = mount(<AuditPanel api={api} />);
    await flushAsync();
    await act(async () => {
      findButton(container, 'Load more').click();
    });
    await flushAsync();
    expect(container.textContent).toContain('Unexpected reply from the audit list');
    expect(container.textContent).toContain('alice');
  });

  it('works end-to-end against createAuditRoutes on temporaryDb behind fetch', async () => {
    const temp = await temporaryDb('sqlite');
    try {
      await writeAudit(temp.client, {
        actor: 'alice',
        authMethod: 'local',
        resourceType: 'api_key',
        resourceId: 'k1',
        action: 'api_key.create',
        summary: 'Created key',
        tenantId: 'default',
      });
      await writeAudit(temp.client, {
        actor: 'bob',
        authMethod: 'oidc',
        resourceType: 'settings',
        resourceId: 's1',
        action: 'settings.update',
        summary: 'Updated settings',
        tenantId: 'default',
      });

      const actor: Actor = { subject: 'admin', authMethod: 'local', tenantId: 'default', roles: ['admin'] };
      const handler = createAuditRoutes({
        client: temp.client,
        authenticate: () => actor,
      });

      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return handler(new Request(`http://localhost${url}`, init));
      });

      const container = mount(<AuditPanel api={auditApi()} />);
      await flushAsync();

      expect(container.textContent).toContain('alice');
      expect(container.textContent).toContain('bob');

      act(() => {
        setInputValue(findInputByLabel(container, 'Actor'), 'alice');
      });
      await act(async () => {
        findButton(container, 'Filter').click();
      });
      await flushAsync();

      expect(container.textContent).toContain('alice');
      expect(container.textContent).not.toContain('bob');
    } finally {
      await temp.cleanup();
    }
  });
});
