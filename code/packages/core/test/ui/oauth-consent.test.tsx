// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { OAuthConsentView } from '../../src/ui/index.js';
import type { OAuthConsentScope, OAuthConsentViewProps } from '../../src/ui/index.js';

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
});

const scopes: OAuthConsentScope[] = [
  { name: 'tasks:read', label: 'Read tasks', description: 'View your task list.' },
  { name: 'wiki:write' },
];

function props(overrides: Partial<OAuthConsentViewProps> = {}): OAuthConsentViewProps {
  return {
    clientName: 'Example Client',
    scopes,
    user: { name: 'Ada Lovelace' },
    onApprove: vi.fn(),
    onDeny: vi.fn(),
    ...overrides,
  };
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((el) => el.textContent === label);
  if (!found) throw new Error(`no button ${label}`);
  return found;
}

describe('OAuthConsentView', () => {
  it('shows the client name, user identity and requested scopes', () => {
    const container = mount(<OAuthConsentView {...props()} />);
    expect(container.querySelector('h1')?.textContent).toBe('Authorize Example Client');
    expect(container.textContent).toContain('Signed in as Ada Lovelace');
    const items = [...container.querySelectorAll('li')].map((li) => li.textContent);
    expect(items).toEqual(['Read tasksView your task list.', 'wiki:write']);
  });

  it('calls only the callback for the chosen action', () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const container = mount(<OAuthConsentView {...props({ onApprove, onDeny })} />);
    act(() => button(container, 'Approve').click());
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onDeny).not.toHaveBeenCalled();
    act(() => button(container, 'Deny').click());
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it('disables both actions while a decision is being submitted', () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const container = mount(<OAuthConsentView {...props({ busy: true, onApprove, onDeny })} />);
    expect(button(container, 'Approve').disabled).toBe(true);
    expect(button(container, 'Deny').disabled).toBe(true);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    act(() => {
      button(container, 'Approve').click();
      button(container, 'Deny').click();
    });
    expect(onApprove).not.toHaveBeenCalled();
    expect(onDeny).not.toHaveBeenCalled();
  });

  it('shows a loading state without scopes or actions', () => {
    const container = mount(<OAuthConsentView {...props({ loading: true })} />);
    expect(container.querySelector('[data-state="loading"]')).not.toBeNull();
    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(container.querySelectorAll('li')).toHaveLength(0);
  });

  it('announces an error and keeps the actions available for retry', () => {
    const container = mount(<OAuthConsentView {...props({ error: 'Could not record your decision.' })} />);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Could not record your decision.');
    expect(button(container, 'Approve').disabled).toBe(false);
    expect(button(container, 'Deny').disabled).toBe(false);
  });
});
