// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createApiKeyRoutes,
  createDbApiKeyStore,
  type Actor,
} from '../../src/auth/index.js';
import {
  apiKeysMigrations,
  coreMigrations,
} from '../../src/db/index.js';
import { temporaryDb } from '../../src/testing/index.js';
import {
  ApiKeysApiError,
  ApiKeysPanel,
  apiKeysApi,
  type ApiKeyItem,
  type ApiKeyScopeOption,
  type ApiKeysApi,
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

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

const SCOPES: ApiKeyScopeOption[] = [
  { id: 'read', label: 'Read', description: 'Read-only access to resources' },
  { id: 'write', label: 'Write', description: 'Create and update resources' },
  { id: 'admin', label: 'Admin', description: 'Full administrative access' },
];

const SAMPLE_KEYS: ApiKeyItem[] = [
  {
    id: 'key-active',
    name: 'CI Runner',
    prefix: 'rsch_abc123',
    userId: 'user-1',
    scopes: ['read', 'write'],
    rateLimitRpm: null,
    expiresAt: '2099-01-01T00:00:00.000Z',
    lastUsedAt: '2026-12-20T12:00:00.000Z',
    revokedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
  },
  {
    id: 'key-expired',
    name: 'Old Script',
    prefix: 'rsch_exp456',
    userId: 'user-2',
    scopes: ['read'],
    rateLimitRpm: null,
    expiresAt: '2020-01-01T00:00:00.000Z',
    lastUsedAt: null,
    revokedAt: null,
    createdAt: '2019-01-01T00:00:00.000Z',
  },
  {
    id: 'key-revoked',
    name: 'Compromised Token',
    prefix: 'rsch_rev789',
    userId: 'user-3',
    scopes: ['admin'],
    rateLimitRpm: null,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: '2026-12-10T08:00:00.000Z',
    createdAt: '2026-11-01T00:00:00.000Z',
  },
];

describe('ApiKeysPanel', () => {
  it('passes extra create fields to onCreated and resets them on reopening', async () => {
    const created = { ...SAMPLE_KEYS[0]!, key: 'secret' };
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue(created),
      revoke: vi.fn(),
    };
    const onCreated = vi.fn();
    const container = mount(<ApiKeysPanel api={api} onCreated={onCreated} createFields={[
      { type: 'select', name: 'endpoint', label: 'Endpoint', required: true, defaultValue: 'one', options: [
        { value: 'one', label: 'One' }, { value: 'two', label: 'Two' },
      ] },
      { type: 'text', name: 'note', label: 'Note', placeholder: 'Binding note', defaultValue: 'initial' },
    ]} />);
    await flushAsync();
    act(() => findButton(container, 'Create key').click());
    const endpoint = container.querySelector<HTMLSelectElement>('select[name="endpoint"]');
    const note = container.querySelector<HTMLInputElement>('input[name="note"]');
    expect(endpoint?.value).toBe('one');
    expect(endpoint?.required).toBe(true);
    expect(note?.placeholder).toBe('Binding note');
    act(() => {
      endpoint!.value = 'two';
      endpoint!.dispatchEvent(new Event('change', { bubbles: true }));
      setInputValue(note!, 'custom');
      setInputValue(container.querySelector<HTMLInputElement>('input[name="name"]')!, 'Bound key');
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onCreated).toHaveBeenCalledWith(created, { endpoint: 'two', note: 'custom' });
    act(() => findButton(document.body, 'Done').click());
    act(() => findButton(container, 'Create key').click());
    expect(container.querySelector<HTMLSelectElement>('select[name="endpoint"]')?.value).toBe('one');
    expect(container.querySelector<HTMLInputElement>('input[name="note"]')?.value).toBe('initial');
  });

  it('validates required extras, resets cancelled values, and reports async callback errors without losing the key', async () => {
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ ...SAMPLE_KEYS[0]!, key: 'retained-secret' }),
      revoke: vi.fn(),
    };
    const onCreated = vi.fn().mockRejectedValue(new Error('Endpoint binding failed'));
    const container = mount(<ApiKeysPanel api={api} onCreated={onCreated} createFields={[
      { type: 'text', name: 'endpoint', label: 'Endpoint', required: true },
    ]} />);
    await flushAsync();
    act(() => findButton(container, 'Create key').click());
    act(() => setInputValue(container.querySelector<HTMLInputElement>('input[name="endpoint"]')!, 'discarded'));
    act(() => findButton(container, 'Cancel').click());
    act(() => findButton(container, 'Create key').click());
    expect(container.querySelector<HTMLInputElement>('input[name="endpoint"]')?.value).toBe('');
    act(() => setInputValue(container.querySelector<HTMLInputElement>('input[name="name"]')!, 'Bound key'));
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(api.create).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Endpoint is required.');
    act(() => setInputValue(container.querySelector<HTMLInputElement>('input[name="endpoint"]')!, 'inbox'));
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ key: 'retained-secret' }), { endpoint: 'inbox' });
    expect(container.textContent).toContain('Key created, but follow-up failed.');
    expect(document.body.textContent).not.toContain('Endpoint binding failed');
    expect(container.querySelector('form')).toBeNull();
    expect(document.body.querySelector('[data-secret-once="true"]')?.textContent).toBe('retained-secret');
  });

  it.each([
    ['Error', new Error('SQLSTATE 23505 at INTERNAL_HOST_MARKER token=INTERNAL_SECRET_MARKER')],
    ['string', 'SQLSTATE 23505 at INTERNAL_HOST_MARKER token=INTERNAL_SECRET_MARKER'],
    ['object', { message: 'INTERNAL_HOST_MARKER token=INTERNAL_SECRET_MARKER' }],
  ])('shows fixed text when onCreated rejects with a %s and keeps the created key', async (_kind, rejection) => {
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ ...SAMPLE_KEYS[0]!, key: 'retained-secret' }),
      revoke: vi.fn(),
    };
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level));
    const onCreated = vi.fn().mockRejectedValue(rejection);
    const container = mount(<ApiKeysPanel api={api} onCreated={onCreated} />);
    await flushAsync();
    act(() => findButton(container, 'Create key').click());
    act(() => setInputValue(container.querySelector<HTMLInputElement>('input[name="name"]')!, 'CI Runner'));
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushAsync();

    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Key created, but follow-up failed.');
    expect(document.body.innerHTML).not.toMatch(/INTERNAL_SECRET_MARKER|INTERNAL_HOST_MARKER|SQLSTATE|Failed to create/);
    expect(document.body.querySelector('[data-secret-once="true"]')?.textContent).toBe('retained-secret');
    expect(container.querySelector('tbody')?.textContent).toContain('CI Runner');
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it('create shows the key once in SecretOnceDialog and removes it when closed', async () => {
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({
        key: 'rsch_secret_once_value_999',
        id: 'key-new',
        name: 'Deploy Key',
        prefix: 'rsch_secret_',
        userId: null,
        scopes: ['read'],
        rateLimitRpm: null,
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: '2026-12-26T00:00:00.000Z',
      }),
      revoke: vi.fn(),
    };

    const container = mount(
      <ApiKeysPanel api={api} scopes={SCOPES} defaultScopes={['read']} />,
    );
    await flushAsync();

    expect(container.querySelector('[data-state="empty"]')).not.toBeNull();

    act(() => {
      findButton(container, 'Create key').click();
    });

    const nameInput = container.querySelector<HTMLInputElement>('input[name="name"]');
    expect(nameInput).not.toBeNull();
    act(() => {
      setInputValue(nameInput!, 'Deploy Key');
    });

    const readCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"][value="read"]');
    const writeCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"][value="write"]');
    expect(readCheckbox?.checked).toBe(true);
    expect(writeCheckbox?.checked).toBe(false);

    const form = container.querySelector('form');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushAsync();

    expect(api.create).toHaveBeenCalledWith({
      name: 'Deploy Key',
      scopes: ['read'],
      expiresAt: null,
      rateLimitRpm: null,
    });

    const secretEl = document.body.querySelector('[data-secret-once="true"]');
    expect(secretEl?.textContent).toBe('rsch_secret_once_value_999');

    act(() => {
      findButton(document.body, 'Done').click();
    });

    expect(document.body.querySelector('[data-secret-once="true"]')).toBeNull();
    expect(container.textContent).toContain('Deploy Key');
  });

  it('revoke requires a second click in ConfirmDialog before calling api.revoke', async () => {
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue([SAMPLE_KEYS[0]!]),
      create: vi.fn(),
      revoke: vi.fn().mockResolvedValue({
        ...SAMPLE_KEYS[0]!,
        revokedAt: '2026-12-26T10:00:00.000Z',
      }),
    };

    const container = mount(<ApiKeysPanel api={api} scopes={SCOPES} />);
    await flushAsync();

    act(() => {
      findButton(container, 'Revoke').click();
    });

    // First click only opens ConfirmDialog; revoke must not be called yet.
    expect(api.revoke).not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-component="dialog"]')).not.toBeNull();

    // Cancelling closes the dialog without revoking.
    act(() => {
      findButton(document.body, 'Cancel').click();
    });
    expect(api.revoke).not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-component="dialog"]')).toBeNull();

    // Open again and confirm (second click).
    act(() => {
      findButton(container, 'Revoke').click();
    });
    await act(async () => {
      findButton(document.body, 'Revoke key').click();
    });
    await flushAsync();

    expect(api.revoke).toHaveBeenCalledTimes(1);
    expect(api.revoke).toHaveBeenCalledWith('key-active');
    expect(container.textContent).toContain('Revoked');
  });

  it('renders error state with retry and recovers on retry', async () => {
    const listMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValueOnce(SAMPLE_KEYS);

    const api: ApiKeysApi = {
      list: listMock,
      create: vi.fn(),
      revoke: vi.fn(),
    };

    const container = mount(<ApiKeysPanel api={api} scopes={SCOPES} />);
    await flushAsync();

    const errorState = container.querySelector('[data-component="request-state"][data-state="error"]');
    expect(errorState).not.toBeNull();
    expect(errorState?.textContent).toContain('Network timeout');

    await act(async () => {
      findButton(container, 'Retry').click();
    });
    await flushAsync();

    expect(listMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-state="error"]')).toBeNull();
    expect(container.textContent).toContain('CI Runner');
  });

  it('renders no-access state when api.list rejects with 401 or 403', async () => {
    const api: ApiKeysApi = {
      list: vi.fn().mockRejectedValue(new ApiKeysApiError(403, 'Forbidden')),
      create: vi.fn(),
      revoke: vi.fn(),
    };

    const container = mount(<ApiKeysPanel api={api} scopes={SCOPES} />);
    await flushAsync();

    const noAccessState = container.querySelector('[data-component="request-state"][data-state="no-access"]');
    expect(noAccessState).not.toBeNull();
    expect(container.querySelector('button')).toBeNull();
  });

  it('marks expired and revoked keys and shows owner column when canManageAll is true', async () => {
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue(SAMPLE_KEYS),
      create: vi.fn(),
      revoke: vi.fn(),
    };

    const container = mount(
      <ApiKeysPanel api={api} scopes={SCOPES} canManageAll={true} />,
    );
    await flushAsync();

    const rows = Array.from(container.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(3);

    expect(rows[0]!.textContent).toContain('Active');
    expect(rows[1]!.textContent).toContain('Expired');
    expect(rows[2]!.textContent).toContain('Revoked');

    // Owner column is visible when canManageAll is true.
    expect(container.textContent).toContain('user-1');
    expect(container.textContent).toContain('user-2');

    // Already-revoked key has disabled Revoke button.
    const revokedRowButton = rows[2]!.querySelector('button');
    expect(revokedRowButton?.disabled).toBe(true);
  });

  it('apiKeysApi targets baseUrl routes and maps 401/403 to ApiKeysApiError', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ items: [SAMPLE_KEYS[0]] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ...SAMPLE_KEYS[0], key: 'af_test_1' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, { status: 204 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'forbidden', message: 'Denied' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
      );

    vi.stubGlobal('fetch', fetchMock);

    const client = apiKeysApi('/custom/keys/');
    const list = await client.list();
    expect(list).toHaveLength(1);
    expect(list[0]?.prefix).toBe('rsch_abc123');
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/custom/keys',
      expect.objectContaining({ credentials: 'same-origin' }),
    );

    const created = await client.create({ name: 'Test', scopes: ['read'] });
    expect(created.key).toBe('af_test_1');
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/custom/keys',
      expect.objectContaining({ method: 'POST' }),
    );

    await client.revoke('key/1');
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/custom/keys/key%2F1',
      expect.objectContaining({ method: 'DELETE' }),
    );

    await expect(client.list()).rejects.toMatchObject({
      name: 'ApiKeysApiError',
      status: 403,
    });
  });

  it('keeps table and open form on refresh error, prevents double submit, and refuses past expiry', async () => {
    let resolveCreate!: (value: ApiKeyItem & { key: string }) => void;
    const api: ApiKeysApi = {
      list: vi
        .fn()
        .mockResolvedValueOnce([SAMPLE_KEYS[0]!])
        .mockRejectedValueOnce(new Error('Refresh failed')),
      create: vi.fn(
        () =>
          new Promise<ApiKeyItem & { key: string }>((resolve) => {
            resolveCreate = resolve;
          }),
      ),
      revoke: vi.fn(),
    };

    const container = mount(<ApiKeysPanel api={api} scopes={SCOPES} defaultScopes={['read']} />);
    await flushAsync();

    act(() => {
      findButton(container, 'Create key').click();
    });
    const nameInput = container.querySelector<HTMLInputElement>('input[name="name"]')!;
    const expiresInput = container.querySelector<HTMLInputElement>('input[name="expiresAt"]')!;
    act(() => {
      setInputValue(nameInput, 'Locked Key');
      setInputValue(expiresInput, '2020-01-01');
    });

    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain('Expiration date must be in the future.');
    expect(api.create).not.toHaveBeenCalled();

    act(() => {
      setInputValue(expiresInput, '2099-01-02');
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(api.create).toHaveBeenCalledTimes(1);

    await act(async () => {
      findButton(container, 'Refresh').click();
    });
    await flushAsync();

    expect(container.textContent).toContain('Refresh failed');
    expect(container.textContent).toContain('CI Runner');
    expect(container.querySelector('form')).not.toBeNull();
    expect(findButton(container, 'Retry')).toBeDefined();

    await act(async () => {
      resolveCreate({ ...SAMPLE_KEYS[0]!, id: 'key-locked', name: 'Locked Key', key: 'af_locked_secret' });
    });
    await flushAsync();
    expect(document.body.querySelector('[data-secret-once="true"]')?.textContent).toBe('af_locked_secret');
  });

  it('works end-to-end against createApiKeyRoutes on temporaryDb behind fetch', async () => {
    const temp = await temporaryDb('sqlite', { migrations: [...coreMigrations, ...apiKeysMigrations] });
    try {
      const store = createDbApiKeyStore(temp.client, { service: 'test' });
      const actor: Actor = { subject: 'u1', authMethod: 'oidc', tenantId: 'default', roles: ['admin'] };
      const handler = createApiKeyRoutes({
        store,
        authenticate: () => actor,
        csrf: false,
        canManageAll: true,
        allowedScopes: ['read', 'write'],
      });

      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const req = new Request(`http://localhost${url}`, init);
        return handler(req);
      });

      const container = mount(
        <ApiKeysPanel scopes={SCOPES} defaultScopes={['read']} />,
      );
      await flushAsync();

      act(() => {
        findButton(container, 'Create key').click();
      });
      act(() => {
        setInputValue(container.querySelector<HTMLInputElement>('input[name="name"]')!, 'Real Route Key');
        setInputValue(container.querySelector<HTMLInputElement>('input[name="expiresAt"]')!, '2099-05-01');
      });
      await act(async () => {
        container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      await flushAsync();

      const secret = document.body.querySelector('[data-secret-once="true"]')?.textContent;
      expect(secret).toMatch(/^test_/);
      expect(container.textContent).toContain('Real Route Key');

      // Unknown field and both expiresInDays + expiresAt return 400.
      const unknownRes = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Bad', scopes: [], bogus: true }),
      });
      expect(unknownRes.status).toBe(400);

      const bothRes = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Both',
          scopes: [],
          expiresInDays: 5,
          expiresAt: '2099-05-01T00:00:00.000Z',
        }),
      });
      expect(bothRes.status).toBe(400);
    } finally {
      await temp.cleanup();
    }
  });

  it('shows sign-in alert on 401/403 refresh and drops stale list responses after create or revoke', async () => {
    let resolveSlowRefresh!: (items: ApiKeyItem[]) => void;
    const listMock = vi
      .fn()
      .mockResolvedValueOnce([SAMPLE_KEYS[0]!])
      .mockImplementationOnce(
        () =>
          new Promise<ApiKeyItem[]>((resolve) => {
            resolveSlowRefresh = resolve;
          }),
      )
      .mockRejectedValueOnce(new ApiKeysApiError(401, 'Unauthorized'));

    const api: ApiKeysApi = {
      list: listMock,
      create: vi.fn().mockResolvedValue({
        ...SAMPLE_KEYS[0]!,
        id: 'key-created-race',
        name: 'Race Winner',
        key: 'af_race_secret',
      }),
      revoke: vi.fn(),
    };

    const container = mount(<ApiKeysPanel api={api} scopes={SCOPES} />);
    await flushAsync();

    // Start a slow refresh, then create a key before refresh resolves.
    act(() => {
      findButton(container, 'Refresh').click();
    });
    act(() => {
      findButton(container, 'Create key').click();
    });
    act(() => {
      setInputValue(container.querySelector<HTMLInputElement>('input[name="name"]')!, 'Race Winner');
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushAsync();
    expect(container.textContent).toContain('Race Winner');

    // Now the older refresh resolves with only SAMPLE_KEYS[0] — must be dropped!
    await act(async () => {
      resolveSlowRefresh([SAMPLE_KEYS[0]!]);
    });
    await flushAsync();
    expect(container.textContent).toContain('Race Winner');

    // Refresh returning 401 shows alert above table instead of blanking out.
    await act(async () => {
      findButton(container, 'Refresh').click();
    });
    await flushAsync();
    expect(container.textContent).toContain('You no longer have access. Sign in again.');
    expect(container.textContent).toContain('Race Winner');
  });

  it('reports an error instead of an empty list when the API keys reply is unexpected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const fetchContainer = mount(<ApiKeysPanel scopes={SCOPES} />);
    await flushAsync();

    expect(fetchContainer.querySelector('[data-state="error"]')).not.toBeNull();
    expect(fetchContainer.querySelector('[data-state="empty"]')).toBeNull();
    expect(fetchContainer.textContent).toContain('Unexpected reply from the API keys list');
    expect(fetchContainer.textContent).not.toContain('No API keys yet');

    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue({} as unknown as ApiKeyItem[]),
      create: vi.fn(),
      revoke: vi.fn(),
    };

    const customContainer = mount(<ApiKeysPanel api={api} scopes={SCOPES} />);
    await flushAsync();

    expect(customContainer.querySelector('[data-state="error"]')).not.toBeNull();
    expect(customContainer.querySelector('[data-state="empty"]')).toBeNull();
    expect(customContainer.textContent).toContain('Unexpected reply from the API keys list');
    expect(customContainer.textContent).not.toContain('No API keys yet');
  });

  it('sends the requests-per-minute limit, shows it in the table, and refuses 0', async () => {
    const createMock = vi.fn().mockResolvedValue({
      key: 'svc_secret_rpm',
      id: 'key-rpm',
      name: 'Limited Key',
      prefix: 'svc_limited',
      userId: null,
      scopes: ['read'],
      rateLimitRpm: 120,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: '2026-12-26T00:00:00.000Z',
    });
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue([]),
      create: createMock,
      revoke: vi.fn(),
    };

    const container = mount(<ApiKeysPanel api={api} scopes={SCOPES} defaultScopes={['read']} />);
    await flushAsync();

    act(() => {
      findButton(container, 'Create key').click();
    });
    act(() => {
      setInputValue(container.querySelector<HTMLInputElement>('input[name="name"]')!, 'Limited Key');
    });
    const rateInput = container.querySelector<HTMLInputElement>('input[name="rateLimitRpm"]');
    expect(rateInput).not.toBeNull();

    act(() => {
      setInputValue(rateInput!, '0');
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Requests per minute must be a positive whole number.');

    act(() => {
      setInputValue(rateInput!, '120');
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushAsync();

    expect(createMock).toHaveBeenCalledWith({
      name: 'Limited Key',
      scopes: ['read'],
      expiresAt: null,
      rateLimitRpm: 120,
    });
    expect(container.textContent).toContain('120');

    act(() => {
      findButton(document.body, 'Done').click();
    });
  });

  it('deletes a revoked key only after confirmation and removes it from the list', async () => {
    const deleteMock = vi.fn().mockResolvedValue(undefined);
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue([SAMPLE_KEYS[0]!, SAMPLE_KEYS[2]!]),
      create: vi.fn(),
      revoke: vi.fn(),
      delete: deleteMock,
    };

    const container = mount(<ApiKeysPanel api={api} scopes={SCOPES} />);
    await flushAsync();

    const rows = Array.from(container.querySelectorAll('tbody tr'));
    const activeDelete = Array.from(rows[0]!.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Delete',
    );
    expect(activeDelete).toBeUndefined();

    const revokedDelete = Array.from(rows[1]!.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Delete',
    );
    expect(revokedDelete).toBeDefined();

    act(() => {
      revokedDelete!.click();
    });
    expect(deleteMock).not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-component="dialog"]')).not.toBeNull();

    await act(async () => {
      findButton(document.body, 'Delete key').click();
    });
    await flushAsync();

    expect(deleteMock).toHaveBeenCalledWith('key-revoked');
    expect(container.textContent).not.toContain('Compromised Token');
  });

  it('shows no delete button when the API has no delete function', async () => {
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue([SAMPLE_KEYS[2]!]),
      create: vi.fn(),
      revoke: vi.fn(),
    };

    const container = mount(<ApiKeysPanel api={api} scopes={SCOPES} />);
    await flushAsync();

    expect(container.textContent).toContain('Compromised Token');
    const labels = Array.from(container.querySelectorAll('button')).map((button) => button.textContent?.trim());
    expect(labels).not.toContain('Delete');
  });

  it('hides Delete in the default client when the list advertises no store support', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ items: [SAMPLE_KEYS[2]!] }),
      { headers: { 'content-type': 'application/json', 'x-api-key-permanent-delete': 'false' } },
    )));
    const container = mount(<ApiKeysPanel />);
    await flushAsync();
    expect(container.textContent).toContain('Compromised Token');
    expect(Array.from(container.querySelectorAll('button')).map((button) => button.textContent?.trim())).not.toContain('Delete');
  });

  it('apiKeysApi permanently deletes a key at baseUrl routes', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = apiKeysApi('/custom/keys/');
    await client.delete?.('key/1');

    expect(fetchMock).toHaveBeenCalledWith(
      '/custom/keys/key%2F1?permanent=true',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('shows Created and Last used between Status and Expires, with Never for an unused key', async () => {
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue([SAMPLE_KEYS[0]!, SAMPLE_KEYS[1]!]),
      create: vi.fn(),
      revoke: vi.fn(),
    };

    const container = mount(<ApiKeysPanel api={api} />);
    await flushAsync();

    const headers = Array.from(container.querySelectorAll('thead th')).map((th) =>
      th.textContent?.replace(/[↑↓↕]/g, ''),
    );
    const status = headers.indexOf('Status');
    expect(headers.slice(status, status + 4)).toEqual(['Status', 'Created', 'Last used', 'Expires']);

    const cells = Array.from(container.querySelectorAll('tbody tr')).map((tr) =>
      Array.from(tr.querySelectorAll('td')).map((td) => td.textContent),
    );
    const date = (value: string): string => new Date(value).toLocaleDateString();
    expect(cells[0]![status + 1]).toBe(date(SAMPLE_KEYS[0]!.createdAt));
    expect(cells[0]![status + 2]).toBe(date(SAMPLE_KEYS[0]!.lastUsedAt!));
    expect(cells[1]![status + 1]).toBe(date(SAMPLE_KEYS[1]!.createdAt));
    expect(cells[1]![status + 2]).toBe('Never');
  });

  it('sorts by Last used with the keys never used next to each other', async () => {
    const used = SAMPLE_KEYS[0]!;
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue([
        { ...used, id: 'a', name: 'never-a', lastUsedAt: null },
        { ...used, id: 'b', name: 'used-late', lastUsedAt: '2026-12-20T12:00:00.000Z' },
        { ...used, id: 'c', name: 'never-c', lastUsedAt: null },
        { ...used, id: 'd', name: 'used-early', lastUsedAt: '2026-02-03T12:00:00.000Z' },
      ]),
      create: vi.fn(),
      revoke: vi.fn(),
    };

    const container = mount(<ApiKeysPanel api={api} />);
    await flushAsync();

    const names = (): (string | null | undefined)[] =>
      Array.from(container.querySelectorAll('tbody tr td:first-child div div')).map((el) => el.textContent);
    const sortButton = (): HTMLButtonElement => {
      const btn = Array.from(container.querySelectorAll<HTMLButtonElement>('thead button')).find((el) =>
        el.textContent?.startsWith('Last used'),
      );
      if (!btn) throw new Error('Last used is not sortable');
      return btn;
    };

    act(() => sortButton().click());
    expect(names()).toEqual(['used-early', 'used-late', 'never-a', 'never-c']);

    act(() => sortButton().click());
    expect(names()).toEqual(['never-a', 'never-c', 'used-late', 'used-early']);
  });

  it('shows a copyable MCP client configuration by default', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      const api: ApiKeysApi = {
        list: vi.fn().mockResolvedValue([]),
        create: vi.fn(),
        revoke: vi.fn(),
      };

      const container = mount(<ApiKeysPanel api={api} />);
      await flushAsync();

      expect(container.textContent).toContain('MCP Client Configuration');
      const pre = container.querySelector('pre');
      expect(pre).not.toBeNull();
      expect(JSON.parse(pre!.textContent ?? '')).toEqual({
        mcpServers: {
          service: {
            url: `${window.location.origin}/api/mcp`,
            headers: { Authorization: 'Bearer YOUR_API_KEY' },
          },
        },
      });

      const copyButton = findButton(container, 'Copy JSON');
      await act(async () => {
        copyButton.click();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith(pre!.textContent);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(navigator, 'clipboard', originalDescriptor);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it('uses the provided MCP server name and key placeholder', async () => {
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      revoke: vi.fn(),
    };

    const container = mount(
      <ApiKeysPanel api={api} mcp={{ serverName: 'af-rsch', keyPlaceholder: 'YOUR_RSCH_KEY' }} />,
    );
    await flushAsync();

    expect(container.textContent).toContain('MCP Client Configuration');
    const pre = container.querySelector('pre');
    expect(JSON.parse(pre!.textContent ?? '')).toEqual({
      mcpServers: {
        'af-rsch': {
          url: `${window.location.origin}/api/mcp`,
          headers: { Authorization: 'Bearer YOUR_RSCH_KEY' },
        },
      },
    });
    expect(findButton(container, 'Copy JSON')).toBeTruthy();
  });

  it('hides the MCP client configuration when mcp is false', async () => {
    const api: ApiKeysApi = {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      revoke: vi.fn(),
    };

    const container = mount(<ApiKeysPanel api={api} mcp={false} />);
    await flushAsync();

    expect(container.textContent).not.toContain('MCP Client Configuration');
    expect(container.querySelector('pre')).toBeNull();
    expect(Array.from(container.querySelectorAll('button')).map((button) => button.textContent?.trim())).not.toContain('Copy JSON');
  });
});

async function waitForDebounce(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
}

const searchInput = (root: ParentNode): HTMLInputElement =>
  root.querySelector<HTMLInputElement>('input[type="search"]')!;

const inactiveToggle = (root: ParentNode): HTMLInputElement => {
  const label = Array.from(root.querySelectorAll('label')).find(
    (el) => el.textContent?.trim() === 'Show revoked and expired',
  );
  if (!label) throw new Error('Show revoked and expired control not found');
  return label.querySelector('input')!;
};

const rowNames = (root: ParentNode): (string | null | undefined)[] =>
  Array.from(root.querySelectorAll('tbody tr')).map((row) => row.querySelector('td div div')?.textContent);

const key = (id: string, name: string): ApiKeyItem => ({ ...SAMPLE_KEYS[0]!, id, name });

describe('ApiKeysPanel paging, search and inactive keys', () => {
  it('apiKeysApi sends q, cursor and include=inactive and returns the page', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(
      JSON.stringify({ items: [SAMPLE_KEYS[0]], nextCursor: 'next' }),
      { headers: { 'content-type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const client = apiKeysApi('/custom/keys');

    const page = await client.list({ q: 'a b', cursor: 'c1', includeInactive: true });
    expect(page).toEqual({ items: [SAMPLE_KEYS[0]], nextCursor: 'next' });
    expect(fetchMock.mock.calls[0]![0]).toBe('/custom/keys?q=a+b&cursor=c1&include=inactive');

    await client.list({ q: '', includeInactive: false });
    expect(fetchMock.mock.calls[1]![0]).toBe('/custom/keys');
  });

  it('searches after a debounce', async () => {
    const list = vi.fn().mockImplementation(async (query?: { q?: string }) => ({
      items: query?.q ? [key('b', 'Beta')] : [key('a', 'Alpha'), key('b', 'Beta')],
      nextCursor: null,
    }));
    const container = mount(<ApiKeysPanel api={{ list, create: vi.fn(), revoke: vi.fn() }} />);
    await flushAsync();

    act(() => setInputValue(searchInput(container), 'bet'));
    expect(list).toHaveBeenCalledTimes(1);
    await waitForDebounce();

    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith({ q: 'bet', includeInactive: false });
    expect(rowNames(container)).toEqual(['Beta']);
    expect(window.location.search).toBe('');

    act(() => setInputValue(searchInput(container), 'bet '));
    await waitForDebounce();
    expect(searchInput(container).value).toBe('bet ');
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('asks for revoked and expired keys only after the control is switched on', async () => {
    const list = vi.fn().mockResolvedValue({ items: [], nextCursor: null });
    const container = mount(<ApiKeysPanel api={{ list, create: vi.fn(), revoke: vi.fn() }} />);
    await flushAsync();

    expect(list).toHaveBeenLastCalledWith({ includeInactive: false });
    expect(inactiveToggle(container).checked).toBe(false);
    expect(container.textContent).toContain('No active API keys');

    act(() => inactiveToggle(container).click());
    await flushAsync();

    expect(list).toHaveBeenLastCalledWith({ includeInactive: true });
    expect(container.textContent).toContain('No API keys yet');
  });

  it('appends the next page on Load more until there is no nextCursor', async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ items: [key('a', 'Alpha')], nextCursor: 'c1' })
      .mockRejectedValueOnce(new Error('page failed'))
      .mockResolvedValueOnce({ items: [key('b', 'Beta')], nextCursor: null });
    const container = mount(<ApiKeysPanel api={{ list, create: vi.fn(), revoke: vi.fn() }} />);
    await flushAsync();

    await act(async () => findButton(container, 'Load more').click());
    expect(container.textContent).toContain('page failed');
    expect(rowNames(container)).toEqual(['Alpha']);

    await act(async () => findButton(container, 'Load more').click());
    expect(list).toHaveBeenLastCalledWith({ cursor: 'c1', includeInactive: false });
    expect(rowNames(container)).toEqual(['Alpha', 'Beta']);
    expect(container.textContent).not.toContain('page failed');
    expect(() => findButton(container, 'Load more')).toThrow();
  });

  it('drops a pending next page when the search changes', async () => {
    let resolveMore!: (page: unknown) => void;
    const list = vi.fn()
      .mockResolvedValueOnce({ items: [key('a', 'Alpha')], nextCursor: 'c1' })
      .mockReturnValueOnce(new Promise((resolve) => { resolveMore = resolve; }))
      .mockResolvedValueOnce({ items: [key('g', 'Gamma')], nextCursor: 'c2' });
    const container = mount(<ApiKeysPanel api={{ list, create: vi.fn(), revoke: vi.fn() }} />);
    await flushAsync();

    act(() => findButton(container, 'Load more').click());
    act(() => setInputValue(searchInput(container), 'gam'));
    await waitForDebounce();
    await act(async () => resolveMore({ items: [key('b', 'Beta')], nextCursor: null }));

    expect(rowNames(container)).toEqual(['Gamma']);
    expect(findButton(container, 'Load more').disabled).toBe(false);
  });

  it('reloads the current search when a revoke overtakes it', async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ items: [key('a', 'Alpha')], nextCursor: null })
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce({ items: [key('g', 'Gamma')], nextCursor: null });
    const revoke = vi.fn().mockResolvedValue(undefined);
    const container = mount(<ApiKeysPanel api={{ list, create: vi.fn(), revoke }} />);
    await flushAsync();

    act(() => setInputValue(searchInput(container), 'gam'));
    await waitForDebounce();
    act(() => findButton(container, 'Revoke').click());
    await act(async () => findButton(document.body, 'Revoke key').click());
    await flushAsync();

    expect(list).toHaveBeenLastCalledWith({ q: 'gam', includeInactive: false });
    expect(rowNames(container)).toEqual(['Gamma']);
  });

  it('hides, finds and reveals keys through the real routes', async () => {
    const temp = await temporaryDb('sqlite', { migrations: [...coreMigrations, ...apiKeysMigrations] });
    try {
      const store = createDbApiKeyStore(temp.client, { service: 'test' });
      const actor: Actor = { subject: 'u1', authMethod: 'oidc', tenantId: 'default', roles: ['admin'] };
      const handler = createApiKeyRoutes({ store, authenticate: () => actor, csrf: false, canManageAll: true });
      vi.stubGlobal('fetch', async (input: string, init?: RequestInit) =>
        handler(new Request(`http://localhost${input}`, init)));
      const client = apiKeysApi();
      await client.create({ name: 'Alpha', scopes: [] });
      const beta = await client.create({ name: 'Beta', scopes: [] });
      await client.revoke(beta.id);

      const container = mount(<ApiKeysPanel />);
      await flushAsync();
      expect(rowNames(container)).toEqual(['Alpha']);

      act(() => inactiveToggle(container).click());
      await flushAsync();
      expect(rowNames(container)).toHaveLength(2);

      act(() => setInputValue(searchInput(container), 'bet'));
      await waitForDebounce();
      expect(rowNames(container)).toEqual(['Beta']);
    } finally {
      await temp.cleanup();
    }
  });

  it('keeps an array-returning list() working, without search, toggle or Load more', async () => {
    const list = vi.fn(async (): Promise<readonly ApiKeyItem[]> => SAMPLE_KEYS);
    const container = mount(<ApiKeysPanel api={{ list, create: vi.fn(), revoke: vi.fn() }} />);
    await flushAsync();

    expect(rowNames(container)).toHaveLength(3);
    expect(searchInput(container)).toBeNull();
    expect(container.textContent).not.toContain('Show revoked and expired');
    expect(() => findButton(container, 'Load more')).toThrow();
  });
});
