// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UsersView, type LocalUserListItem } from '../../src/ui/index.js';

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

function mount(node: ReactNode): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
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

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

const sampleUsers: LocalUserListItem[] = [
  {
    id: 'u1',
    username: 'ada',
    displayName: 'Ada Lovelace',
    email: 'ada@example.com',
    roles: ['admin'],
    disabled: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'u2',
    username: 'grace',
    displayName: 'Grace Hopper',
    email: 'grace@example.com',
    roles: ['user'],
    disabled: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

describe('UsersView', () => {
  it('loads users from /api/auth/local-users and renders them in the table', async () => {
    const fetchMock = vi.fn(async () => Response.json({ items: sampleUsers }));
    vi.stubGlobal('fetch', fetchMock);

    const el = mount(<UsersView />);
    await waitFor(() => el.textContent?.includes('Ada Lovelace'));

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/local-users',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(el.textContent).toContain('ada');
    expect(el.textContent).toContain('ada@example.com');
    expect(el.textContent).toContain('Grace Hopper');
  });

  it('filters users by the search query parameter', async () => {
    window.history.replaceState(null, '', '/?q=grace');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: sampleUsers })));

    const el = mount(<UsersView />);
    await waitFor(() => el.textContent?.includes('Grace Hopper'));

    expect(el.textContent).not.toContain('Ada Lovelace');
    expect(el.textContent).toContain('grace@example.com');
  });

  it('renders an alert when loading users fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'boom' }, { status: 500 })));

    const el = mount(<UsersView />);
    const alert = await waitFor(() => el.querySelector('[role="alert"]'));

    expect(alert.textContent).toBe('Unable to load users.');
  });
});
