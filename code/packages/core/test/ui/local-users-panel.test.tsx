// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AuthenticationSection,
  LocalUsersPanel,
  SettingsPage,
  standardSettingsSections,
  type LocalUserListItem,
} from '../../src/ui/index.js';
import { omittedParts } from './omitted-parts.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactNode): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

function setInputValue(element: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto =
    element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  descriptor?.set?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
}

function findButton(root: ParentNode, text: string): HTMLButtonElement {
  const btn = Array.from(root.querySelectorAll('button')).find((el) => el.textContent?.trim() === text);
  if (!btn) throw new Error(`Button "${text}" not found`);
  return btn;
}

const SAMPLE_USERS: LocalUserListItem[] = [
  {
    id: 'u-admin',
    username: 'admin',
    displayName: 'Site Admin',
    email: 'admin@example.com',
    role: 'admin',
    isActive: true,
  },
  {
    id: 'u-alice',
    username: 'alice',
    displayName: 'Alice User',
    email: 'alice@example.com',
    role: 'user',
    isActive: true,
  },
  {
    id: 'env:breakglass',
    username: 'breakglass',
    role: 'admin',
    isActive: true,
    readOnly: true,
  },
];

describe('LocalUsersPanel', () => {
  it('fails typecheck when required props are omitted', () => {
    // @ts-expect-error localEnabled, isAdmin, and canChangeOwnPassword are required
    const missingAll = () => <LocalUsersPanel />;
    // @ts-expect-error isAdmin is required
    const missingIsAdmin = () => <LocalUsersPanel localEnabled canChangeOwnPassword />;
    // @ts-expect-error localEnabled is required
    const missingLocalEnabled = () => <LocalUsersPanel isAdmin canChangeOwnPassword />;
    // @ts-expect-error canChangeOwnPassword is required
    const missingCanChangeOwnPassword = () => <LocalUsersPanel localEnabled isAdmin />;
    expect([missingAll, missingIsAdmin, missingLocalEnabled, missingCanChangeOwnPassword]).toHaveLength(4);
  });

  it('renders null in OIDC-only mode (localEnabled=false)', () => {
    const html = renderToStaticMarkup(
      <LocalUsersPanel localEnabled={false} isAdmin={true} canChangeOwnPassword={true} users={SAMPLE_USERS} />,
    );
    expect(html).toBe('');
  });

  it.each([
    { localEnabled: false, isAdmin: false, canChangeOwnPassword: false, expectAdmin: false, expectPassword: false },
    { localEnabled: false, isAdmin: false, canChangeOwnPassword: true, expectAdmin: false, expectPassword: false },
    { localEnabled: false, isAdmin: true, canChangeOwnPassword: false, expectAdmin: false, expectPassword: false },
    { localEnabled: false, isAdmin: true, canChangeOwnPassword: true, expectAdmin: false, expectPassword: false },
    { localEnabled: true, isAdmin: false, canChangeOwnPassword: false, expectAdmin: false, expectPassword: false },
    { localEnabled: true, isAdmin: false, canChangeOwnPassword: true, expectAdmin: false, expectPassword: true },
    { localEnabled: true, isAdmin: true, canChangeOwnPassword: false, expectAdmin: true, expectPassword: false },
    { localEnabled: true, isAdmin: true, canChangeOwnPassword: true, expectAdmin: true, expectPassword: true },
  ])(
    'handles prop combination localEnabled=$localEnabled isAdmin=$isAdmin canChangeOwnPassword=$canChangeOwnPassword',
    ({ localEnabled, isAdmin, canChangeOwnPassword, expectAdmin, expectPassword }) => {
      const fetchMock = vi.fn(async () => Response.json({ users: SAMPLE_USERS }));
      vi.stubGlobal('fetch', fetchMock);

      const container = mount(
        <LocalUsersPanel
          localEnabled={localEnabled}
          isAdmin={isAdmin}
          canChangeOwnPassword={canChangeOwnPassword}
          users={SAMPLE_USERS}
        />,
      );

      const hasCreateButton = Array.from(container.querySelectorAll('button')).some(
        (btn) => btn.textContent?.trim() === 'Create user',
      );
      const hasPasswordForm = Array.from(container.querySelectorAll('button')).some(
        (btn) => btn.textContent?.trim() === 'Change password',
      );

      expect(hasCreateButton).toBe(expectAdmin);
      expect(hasPasswordForm).toBe(expectPassword);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('renders user rows with status pills, self badge, and read-only protection', () => {
    const container = mount(
      <LocalUsersPanel
        localEnabled={true}
        isAdmin={true}
        canChangeOwnPassword={true}
        users={SAMPLE_USERS}
        currentUserId="u-admin"
      />,
    );

    expect(container.textContent).toContain('admin');
    expect(container.textContent).toContain('You');
    expect(container.textContent).toContain('alice');
    expect(container.textContent).toContain('breakglass');
    expect(container.textContent).toContain('Env (read-only)');

    const rows = Array.from(container.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(3);

    // Self row has Disable button disabled
    const adminDisable = findButton(rows[0]!, 'Disable');
    expect(adminDisable.disabled).toBe(true);

    // Env read-only row has all mutation buttons disabled
    for (const label of ['Edit', 'Disable', 'Reset password']) {
      expect(findButton(rows[2]!, label).disabled).toBe(true);
    }
  });

  it('collapses secondary table columns on narrow viewports so Actions is not clipped inside SettingsPage', () => {
    const sections = standardSettingsSections({
      ...omittedParts,
      agents: true,
      authentication: {
        oidcEnabled: false,
        localEnabled: true,
        isAdmin: true,
        currentUserId: 'u-admin',
        canChangeOwnPassword: true,
        users: SAMPLE_USERS,
      },
    });
    const container = mount(<SettingsPage sections={sections} />);

    const fieldset = container.querySelector('fieldset');
    expect(fieldset?.className).toContain('min-w-0');
    expect(fieldset?.className).toContain('w-full');

    const tableWrapper = container.querySelector('[data-component="data-table"]');
    expect(tableWrapper?.className).toContain('overflow-x-auto');

    const headers = Array.from(container.querySelectorAll('thead th'));
    expect(headers.map((th) => th.textContent?.replace(/[↑↓↕]/g, '').trim())).toEqual([
      'Username',
      'Name / Email',
      'Role',
      'Status',
      'Actions',
    ]);

    // Secondary columns hide below sm/md breakpoints so 390px mobile fits Username + Actions without clipping
    expect(headers[0]?.className).not.toContain('hidden');
    expect(headers[1]?.className).toMatch(/\bhidden\b/);
    expect(headers[1]?.className).toMatch(/\bmd:table-cell\b/);
    expect(headers[2]?.className).toMatch(/\bhidden\b/);
    expect(headers[2]?.className).toMatch(/\bsm:table-cell\b/);
    expect(headers[3]?.className).toMatch(/\bhidden\b/);
    expect(headers[3]?.className).toMatch(/\bsm:table-cell\b/);
    expect(headers[4]?.className).not.toContain('hidden');

    // Narrow-screen summary details are still rendered inside the Username cell
    const firstRowCells = Array.from(container.querySelectorAll('tbody tr')[0]!.querySelectorAll('td'));
    expect(firstRowCells[0]?.textContent).toContain('Site Admin');
    expect(firstRowCells[0]?.textContent).toContain('admin@example.com');
    expect(firstRowCells[0]?.textContent).toContain('Active');
  });

  it('creates a user, disables with ConfirmDialog, resets password, and changes own password', async () => {
    const onCreateUser = vi.fn();
    const onUpdateUser = vi.fn();
    const onResetPassword = vi.fn();
    const onChangePassword = vi.fn();
    const onPasswordChanged = vi.fn();

    const container = mount(
      <LocalUsersPanel
        localEnabled={true}
        isAdmin={true}
        canChangeOwnPassword={true}
        users={SAMPLE_USERS}
        currentUserId="u-admin"
        onCreateUser={onCreateUser}
        onUpdateUser={onUpdateUser}
        onResetPassword={onResetPassword}
        onChangePassword={onChangePassword}
        onPasswordChanged={onPasswordChanged}
      />,
    );

    // 1. Create user
    await act(async () => {
      findButton(container, 'Create user').click();
    });
    const createUsername = container.querySelector<HTMLInputElement>('input[id$="create-username"]')!;
    const createPassword = container.querySelector<HTMLInputElement>('input[id$="create-password"]')!;
    const createEmail = container.querySelector<HTMLInputElement>('input[id$="create-email"]')!;
    await act(async () => {
      setInputValue(createUsername, 'bob');
      setInputValue(createPassword, 'secret-pass-1');
      setInputValue(createEmail, 'bob@example.com');
    });
    await act(async () => {
      findButton(container, 'Save user').click();
    });
    expect(onCreateUser).toHaveBeenCalledWith({
      username: 'bob',
      password: 'secret-pass-1',
      displayName: null,
      email: 'bob@example.com',
      role: 'user',
    });

    // 1.5 Edit alice and verify self-edit disables role change
    const adminRow = Array.from(container.querySelectorAll('tbody tr'))[0]!;
    await act(async () => {
      findButton(adminRow, 'Edit').click();
    });
    const selfRoleSelect = container.querySelector<HTMLSelectElement>('select[id$="edit-role"]')!;
    expect(selfRoleSelect.disabled).toBe(true);

    const aliceRowForEdit = Array.from(container.querySelectorAll('tbody tr'))[1]!;
    await act(async () => {
      findButton(aliceRowForEdit, 'Edit').click();
    });
    const editDisplayName = container.querySelector<HTMLInputElement>('input[id$="edit-display-name"]')!;
    const editRole = container.querySelector<HTMLSelectElement>('select[id$="edit-role"]')!;
    expect(editRole.disabled).toBe(false);
    await act(async () => {
      setInputValue(editDisplayName, 'Alice Updated');
      setInputValue(editRole, 'admin');
    });
    await act(async () => {
      findButton(container, 'Save changes').click();
    });
    expect(onUpdateUser).toHaveBeenCalledWith('u-alice', {
      displayName: 'Alice Updated',
      email: 'alice@example.com',
      role: 'admin',
    });

    // 2. Disable alice -> ConfirmDialog -> Confirm
    const aliceRow = Array.from(container.querySelectorAll('tbody tr'))[1]!;
    await act(async () => {
      findButton(aliceRow, 'Disable').click();
    });
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Disable local user?');
    await act(async () => {
      findButton(dialog!, 'Disable').click();
    });
    expect(onUpdateUser).toHaveBeenCalledWith('u-alice', { isActive: false });

    // 3. Reset alice password
    await act(async () => {
      findButton(aliceRow, 'Reset password').click();
    });
    const resetPw = container.querySelector<HTMLInputElement>('input[id$="reset-password"]')!;
    const resetConfirm = container.querySelector<HTMLInputElement>('input[id$="reset-password-confirm"]')!;
    await act(async () => {
      setInputValue(resetPw, 'new-alice-pass');
      setInputValue(resetConfirm, 'new-alice-pass');
    });
    await act(async () => {
      findButton(container, 'Confirm reset').click();
    });
    expect(onResetPassword).toHaveBeenCalledWith('u-alice', { newPassword: 'new-alice-pass' });

    // 4. Self password change
    const selfCur = container.querySelector<HTMLInputElement>('input[id$="self-current-password"]')!;
    const selfNew = container.querySelector<HTMLInputElement>('input[id$="self-new-password"]')!;
    const selfConfirm = container.querySelector<HTMLInputElement>('input[id$="self-confirm-password"]')!;
    await act(async () => {
      setInputValue(selfCur, 'old-pass-1');
      setInputValue(selfNew, 'new-self-pass-1');
      setInputValue(selfConfirm, 'new-self-pass-1');
    });
    await act(async () => {
      findButton(container, 'Change password').click();
    });
    expect(onChangePassword).toHaveBeenCalledWith({
      currentPassword: 'old-pass-1',
      newPassword: 'new-self-pass-1',
    });
    expect(onPasswordChanged).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(
      'Your password has been updated and active sessions were revoked. Sign in again with your new password.',
    );
  });

  it('uses baseUrl fetch transport when uncontrolled', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/auth/local-users' && (!init?.method || init.method === 'GET')) {
        return Response.json({ items: SAMPLE_USERS.slice(0, 2), nextCursor: null });
      }
      if (url === '/api/auth/local-users/password' && init?.method === 'POST') {
        return Response.json({ ok: true });
      }
      return Response.json({ error: 'unexpected' }, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const container = mount(
      <LocalUsersPanel localEnabled={true} isAdmin={true} canChangeOwnPassword={true} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/local-users',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
    expect(container.textContent).toContain('admin');
    expect(container.textContent).toContain('alice');
  });

  it('renders distinct no-access (403), not-reachable (network error), and empty states', async () => {
    // 1. 403 -> no-access state
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'Forbidden' }, { status: 403 })),
    );
    const forbiddenContainer = mount(
      <LocalUsersPanel localEnabled={true} isAdmin={true} canChangeOwnPassword={false} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const noAccessEl = forbiddenContainer.querySelector('[data-state="no-access"]');
    expect(noAccessEl).not.toBeNull();
    expect(forbiddenContainer.querySelector('[data-state="error"]')).toBeNull();
    expect(forbiddenContainer.querySelector('[data-state="empty"]')).toBeNull();

    // 2. Network error -> not-reachable / error state with retry
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const networkContainer = mount(
      <LocalUsersPanel localEnabled={true} isAdmin={true} canChangeOwnPassword={false} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const errorEl = networkContainer.querySelector('[data-state="error"]');
    expect(errorEl).not.toBeNull();
    expect(networkContainer.querySelector('[data-state="no-access"]')).toBeNull();
    expect(networkContainer.querySelector('[data-state="empty"]')).toBeNull();
    expect(errorEl?.textContent).not.toBe(noAccessEl?.textContent);
    expect(findButton(networkContainer, 'Retry')).toBeTruthy();

    // 3. Empty list -> empty state
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ items: [], nextCursor: null })),
    );
    const emptyContainer = mount(
      <LocalUsersPanel localEnabled={true} isAdmin={true} canChangeOwnPassword={false} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(emptyContainer.querySelector('[data-state="empty"]')).not.toBeNull();
    expect(emptyContainer.textContent).toContain('No local users');

    // 4. Unexpected reply (missing items array) -> error state, not empty state
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true })),
    );
    const unexpectedContainer = mount(
      <LocalUsersPanel localEnabled={true} isAdmin={true} canChangeOwnPassword={false} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(unexpectedContainer.querySelector('[data-state="error"]')).not.toBeNull();
    expect(unexpectedContainer.querySelector('[data-state="empty"]')).toBeNull();
    expect(unexpectedContainer.textContent).toContain('Unexpected reply from the local users list');
    expect(unexpectedContainer.textContent).not.toContain('No local users');
  });
});

describe('AuthenticationSection', () => {
  it('combines OIDC settings, user panel, and own password for local users', () => {
    const container = mount(
      <AuthenticationSection
        oidcEnabled={true}
        localEnabled={true}
        isAdmin={true}
        authMethod="local"
        canChangeOwnPassword={true}
        users={SAMPLE_USERS}
        oidcSettings={<div>OIDC Issuer: https://idp.example.com</div>}
      />,
    );

    expect(container.textContent).toContain('OIDC enabled');
    expect(container.textContent).toContain('Local login enabled');
    expect(container.textContent).toContain('OIDC Issuer: https://idp.example.com');
    expect(container.textContent).toContain('Create user');
    expect(container.textContent).toContain('Change password');
  });

  it('hides own password form for OIDC users even when canChangeOwnPassword is true', () => {
    const container = mount(
      <AuthenticationSection
        oidcEnabled={true}
        localEnabled={true}
        isAdmin={true}
        authMethod="oidc"
        canChangeOwnPassword={true}
        users={SAMPLE_USERS}
      />,
    );

    expect(container.textContent).toContain('OIDC enabled');
    expect(container.textContent).toContain('Create user');
    expect(container.textContent).not.toContain('Change password');
    expect(container.textContent).not.toContain('Change my password');
  });
});
