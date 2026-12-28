// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { McpServersPanel, type McpServer, type McpServersApi, type McpTestResult } from '../../src/ui/index.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

const server: McpServer = {
  id: 's1',
  name: 'Research',
  url: 'https://mcp.example.test',
  enabled: true,
  scope: 'user',
  defaultEnabled: true,
  userDefaultEnabled: null,
  effectiveDefault: true,
  authHeaderName: 'Authorization',
  hasAuthHeader: true,
  allowedTools: [],
  allowedGroups: [],
  timeoutMs: 30000,
  isOwner: true,
  canEdit: true,
};

function makeApi(rows: McpServer[] = [server]) {
  return {
    list: vi.fn(async () => rows),
    create: vi.fn(async () => undefined),
    update: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    test: vi.fn(async () => ({
      ok: true,
      message: 'Connected',
      tools: [
        { name: 'search', description: 'Search documents', isReadOnly: true },
        { name: 'write', description: 'Write documents', isReadOnly: false },
      ],
    })),
  } satisfies McpServersApi;
}

async function mount(
  api: McpServersApi = makeApi(),
  isAdmin = false,
  onChanged: () => Promise<void> | void = vi.fn(),
  usedBy?: string[],
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => root.render(<McpServersPanel api={api} isAdmin={isAdmin} onChanged={onChanged} usedBy={usedBy} />));
  return { container, root, api, onChanged };
}

function button(root: ParentNode, text: string) {
  const result = [...root.querySelectorAll('button')].find((el) => el.textContent?.trim() === text);
  if (!result) throw new Error(`Missing button: ${text}`);
  return result;
}

async function click(root: ParentNode, text: string) {
  await act(async () => button(root, text).click());
}

async function input(root: ParentNode, name: string, value: string) {
  const el = root.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('McpServersPanel', () => {
  it('says which agents or functions use the servers', async () => {
    const { container } = await mount(makeApi(), false, vi.fn(), ['research agent', 'notes function']);
    expect(container.textContent).toContain('Used by: research agent, notes function.');
    expect(container.textContent).not.toContain('No agent of this service uses MCP servers yet.');
    expect(container.textContent!.indexOf('Used by:')).toBeLessThan(container.textContent!.indexOf('Research'));
  });

  it('uses service metadata even without registered servers', async () => {
    const api = { ...makeApi(), list: vi.fn(async () => []), getUsedBy: () => ['Import function'] };
    const { container } = await mount(api);
    expect(container.textContent).toContain('Used by: Import function.');
    expect(container.textContent).toContain('No MCP servers');
  });

  it('says that no agent uses MCP servers yet and servers are saved for later', async () => {
    const { container } = await mount();
    expect(container.textContent).toContain('No agent of this service uses MCP servers yet. Servers you add here are saved for later.');
    expect(container.textContent).not.toContain('Used by:');
  });

  it.each([false, true])('shows scope choices only to admins: %s', async (isAdmin) => {
    const { container } = await mount(makeApi(), isAdmin);
    expect(container.textContent).toContain('Research');
    await click(container, 'Add server');
    const options = [...container.querySelectorAll('select[name="scope"] option')].map((el) => (el as HTMLOptionElement).value);
    expect(options).toEqual(isAdmin ? ['user', 'global_required', 'global_optional'] : []);
  });

  it('tests new values, chooses tools and creates with onChanged', async () => {
    const { container, api, onChanged } = await mount();
    await click(container, 'Add server');
    await input(container, 'name', 'New server');
    await input(container, 'url', 'https://new.example.test/mcp');
    await input(container, 'authHeaderValue', 'new-secret');
    expect(container.querySelector('[data-tools]')).toBeNull();
    await click(container, 'Test connection');
    expect(api.test).toHaveBeenCalledWith(expect.objectContaining({ name: 'New server', url: 'https://new.example.test/mcp', authHeaderValue: 'new-secret' }));
    expect(container.textContent).toContain('Search documents');
    expect(container.textContent).toContain('Read-only');
    await act(async () => container.querySelector<HTMLInputElement>('input[value="search"]')!.click());
    await click(container, 'Save server');
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ scope: 'user', allowedTools: ['search'], authHeaderValue: 'new-secret' }));
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(container.querySelector('input[type="password"]')).toBeNull();
  });

  it('refuses to save after the last allowed tool is unchecked', async () => {
    const { container, api, onChanged } = await mount(makeApi([{ ...server, allowedTools: ['search'] }]));
    await click(container, 'Edit');
    await click(container, 'Test connection');
    await act(async () => container.querySelector<HTMLInputElement>('input[value="search"]')!.click());
    await click(container, 'Save server');
    expect(api.update).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Select at least one tool or choose All tools.');
    expect(container.querySelector('form')).not.toBeNull();
  });

  it('stores an empty list only when All tools is chosen explicitly for a restricted server', async () => {
    const { container, api } = await mount(makeApi([{ ...server, allowedTools: ['search'] }]));
    await click(container, 'Edit');
    const allTools = container.querySelector<HTMLInputElement>('input[type="radio"][value="all"]');
    expect(allTools).not.toBeNull();
    await act(async () => allTools!.click());
    await click(container, 'Save server');
    expect(api.update).toHaveBeenCalledWith('s1', expect.objectContaining({ allowedTools: [] }));
  });

  it('shows an existing empty allowed list as All tools before testing the connection', async () => {
    const { container } = await mount();
    await click(container, 'Edit');
    expect(container.querySelector<HTMLInputElement>('input[type="radio"][value="all"]')?.checked).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')?.checked).toBe(false);
  });

  it('refuses to create with Only selected tools and no ticks', async () => {
    const { container, api } = await mount();
    await click(container, 'Add server');
    await input(container, 'name', 'Restricted');
    await input(container, 'url', 'https://mcp.example.test');
    const selected = container.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]');
    expect(selected).not.toBeNull();
    await act(async () => selected!.click());
    await click(container, 'Save server');
    expect(api.create).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Select at least one tool or choose All tools.');
  });

  it('tests a saved id and preserves the header when editing without a new value', async () => {
    const { container, api, onChanged } = await mount();
    await click(container, 'Test');
    expect(api.test).toHaveBeenCalledWith({ id: 's1' });
    await click(container, 'Edit');
    expect(container.querySelector<HTMLInputElement>('input[name="authHeaderValue"]')!.value).toBe('');
    expect(container.textContent).toContain('Leave blank to keep');
    await input(container, 'name', 'Renamed');
    await click(container, 'Save server');
    const [id, patch] = (api as ReturnType<typeof makeApi>).update.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(id).toBe('s1');
    expect(patch.name).toBe('Renamed');
    expect(patch).not.toHaveProperty('authHeaderValue');
    expect(patch.allowedTools).toEqual([]);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('requires a second click to remove and permits cancellation', async () => {
    const { container, api, onChanged } = await mount();
    await click(container, 'Remove');
    expect(api.remove).not.toHaveBeenCalled();
    await click(container, 'Cancel');
    expect(api.remove).not.toHaveBeenCalled();
    await click(container, 'Remove');
    await click(container.querySelector('[role="dialog"]')!, 'Remove');
    expect(api.remove).toHaveBeenCalledWith('s1');
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('honors canEdit and ownership without exposing global scope controls, url, or Test to non-editors', async () => {
    const { container, api } = await mount(makeApi([{ ...server, scope: 'global_required', canEdit: false, isOwner: false }]));
    expect(container.querySelector('select[name="scope"]')).toBeNull();
    expect(container.textContent).not.toContain('https://mcp.example.test');
    expect([...container.querySelectorAll('button')].some((el) => el.textContent === 'Test')).toBe(false);
    expect([...container.querySelectorAll('button')].some((el) => el.textContent === 'Edit')).toBe(false);
    expect([...container.querySelectorAll('button')].some((el) => el.textContent === 'Remove')).toBe(false);
    expect(api.update).not.toHaveBeenCalled();
  });

  it('renders Default on switch for global_optional and personal owner servers', async () => {
    const rows: McpServer[] = [
      { ...server, id: 'g1', name: 'GlobalOpt', scope: 'global_optional', userDefaultEnabled: false, effectiveDefault: true, canEdit: false, isOwner: false },
      { ...server, id: 'p1', name: 'PersonalOwn', scope: 'user', defaultEnabled: true, isOwner: true, canEdit: true },
    ];
    const { container, api } = await mount(makeApi(rows));
    const checkboxes = [...container.querySelectorAll<HTMLInputElement>('li input[type="checkbox"]')];
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]!.checked).toBe(false);
    expect(checkboxes[1]!.checked).toBe(true);
    await act(async () => { checkboxes[0]!.click(); });
    expect(api.update).toHaveBeenCalledWith('g1', { userDefaultEnabled: true });
    await act(async () => { checkboxes[1]!.click(); });
    expect(api.update).toHaveBeenCalledWith('p1', { defaultEnabled: false });
  });

  it('uses test({id}) when editing unchanged connection, blocks changed url with saved header without re-entry, and drops result on input change', async () => {
    const { container, api } = await mount();
    await click(container, 'Edit');
    await click(container, 'Test connection');
    expect(api.test).toHaveBeenCalledWith({ id: 's1' });
    expect(container.textContent).toContain('Search documents');

    await input(container, 'url', 'https://changed.example.test/mcp');
    expect(container.querySelector('[data-tools]')).toBeNull();
    await click(container, 'Test connection');
    expect(api.test).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Enter the header value again to test changed values.');
  });

  it('drops late test results when form is closed or reopened', async () => {
    let resolveTest!: (v: McpTestResult) => void;
    const api = makeApi([server, { ...server, id: 's2', name: 'Two', hasAuthHeader: false }]);
    api.test = vi.fn(() => new Promise<McpTestResult>((resolve) => { resolveTest = resolve; }));
    const { container } = await mount(api);
    const editButtons = [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Edit');
    await act(async () => editButtons[0]!.click());
    await click(container, 'Test connection');
    await click(container, 'Cancel');
    await act(async () => editButtons[1]!.click());
    await act(async () => {
      resolveTest({ ok: true, message: 'StaleOne', tools: [{ name: 'stale_tool', description: 'Stale', isReadOnly: true }] });
    });
    expect(container.textContent).not.toContain('StaleOne');
  });

  it('shows saved allowedTools before test and marks unoffered ones after test so they can be unchecked', async () => {
    const { container, api } = await mount(makeApi([{ ...server, allowedTools: ['search', 'legacy_tool'] }]));
    await click(container, 'Edit');
    expect(container.querySelector<HTMLInputElement>('input[value="legacy_tool"]')?.checked).toBe(true);
    await click(container, 'Test connection');
    expect(container.textContent).toContain('not offered by the server');
    await act(async () => container.querySelector<HTMLInputElement>('input[value="legacy_tool"]')!.click());
    await click(container, 'Save server');
    expect(api.update).toHaveBeenCalledWith('s1', expect.objectContaining({ allowedTools: ['search'] }));
  });

  it('reloads even when onChanged throws and keeps list visible during reload', async () => {
    const api = makeApi();
    const onChanged = vi.fn().mockRejectedValueOnce(new Error('Refresh boom'));
    const { container } = await mount(api, false, onChanged);
    await click(container, 'Add server');
    await input(container, 'name', 'New');
    await input(container, 'url', 'https://new.example.test');
    await click(container, 'Save server');
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Saved, but the page could not be refreshed.');
    expect(container.textContent).toContain('Research');
  });

  it('rejects non-array list reply in McpServersPanel', async () => {
    const api = makeApi();
    api.list = vi.fn(async () => ({} as unknown as McpServer[]));
    const { container } = await mount(api);
    expect(container.textContent).toContain('Unexpected reply from the MCP servers list');
  });

  it('does not reload on inline api object re-renders on the same root and works with fetch handler', async () => {
    const rows: McpServer[] = [];
    const listCalls = vi.fn();
    const handler = async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      if (req.method === 'GET' && url.pathname === '/api/mcp-servers') {
        listCalls();
        return Response.json({ items: rows });
      }
      if (req.method === 'POST' && url.pathname === '/api/mcp-servers') {
        const body = (await req.json()) as { name: string; url: string };
        const created = { ...server, id: 's-route', name: body.name, url: body.url };
        rows.push(created);
        return Response.json(created, { status: 201 });
      }
      return new Response(null, { status: 404 });
    };
    const makeFetchApi = (): McpServersApi => ({
      list: async () => (await (await handler(new Request('http://localhost/api/mcp-servers'))).json()).items,
      create: async (body) => {
        await handler(new Request('http://localhost/api/mcp-servers', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }));
      },
      update: async () => {},
      remove: async () => {},
      test: async () => ({ ok: true, message: 'OK', tools: [] }),
    });

    const { container, root } = await mount(makeFetchApi());
    await act(async () => root.render(<McpServersPanel api={makeFetchApi()} isAdmin={false} />));
    expect(listCalls).toHaveBeenCalledTimes(1);
    await click(container, 'Add server');
    await input(container, 'name', 'Route MCP');
    await input(container, 'url', 'https://mcp.example.com');
    await click(container, 'Save server');
    expect(container.textContent).toContain('Route MCP');
  });
});
