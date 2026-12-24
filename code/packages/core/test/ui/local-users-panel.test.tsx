// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  LocalUsersPanel,
  SettingsDialogue,
  ThemeProvider,
  type LocalUserListItem,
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
  it('renders null in OIDC-only mode (localEnabled=false)', () => {
    const html = renderToStaticMarkup(<LocalUsersPanel localEnabled={false} users={SAMPLE_USERS} />);
    expect(html).toBe('');
  });

  it('renders user rows with status pills, self badge, and read-only protection', () => {
    const container = mount(
      <LocalUsersPanel users={SAMPLE_USERS} currentUserId="u-admin" />,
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

  it('creates a user, disables with ConfirmDialog, resets password, and changes own password', async () => {
    const onCreateUser = vi.fn();
    const onUpdateUser = vi.fn();
    const onResetPassword = vi.fn();
    const onChangePassword = vi.fn();
    const onPasswordChanged = vi.fn();

    const container = mount(
      <LocalUsersPanel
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
        return Response.json({ users: SAMPLE_USERS.slice(0, 2) });
      }
      if (url === '/api/auth/local-users/password' && init?.method === 'POST') {
        return Response.json({ ok: true });
      }
      return Response.json({ error: 'unexpected' }, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const container = mount(<LocalUsersPanel />);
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

  it('integrates optionally into SettingsDialogue via the localUsers prop', () => {
    const container = mount(
      <ThemeProvider>
        <SettingsDialogue
          open
          onClose={() => undefined}
          localUsers={<LocalUsersPanel users={SAMPLE_USERS} />}
        />
      </ThemeProvider>,
    );

    const tab = findButton(container, 'Local Users');
    act(() => tab.click());
    expect(container.textContent).toContain('Create user');
    expect(container.textContent).toContain('alice');
  });
});
