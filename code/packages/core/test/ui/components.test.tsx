// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import * as uiExports from '../../src/ui/index.js';
import {
  AppShell,
  Button,
  ConfirmDialog,
  FormField,
  Input,
  LoginScreen,
  PageLayout,
  RequestState,
  Select,
  StatusPill,
  Switch,
  Tabs,
  Textarea,
  ThemeProvider,
  ThemeToggleButton,
  useTheme,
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
});

function click(element: Element | null): void {
if (!(element instanceof HTMLElement)) throw new Error('element not found');
act(() => element.click());
}

describe('@agent-fabric/core/ui components (static render)', () => {
  it('ThemeProvider provides theme context', () => {
    let captured: ReturnType<typeof useTheme> | undefined;
    function Probe() {
      captured = useTheme();
      return null;
    }
    renderToStaticMarkup(
      <ThemeProvider defaultMode="dark">
        <Probe />
      </ThemeProvider>,
    );
    expect(captured).toBeDefined();
    expect(captured!.mode).toBe('dark');
    expect(typeof captured!.toggle).toBe('function');
  });

  it.each(['getter', 'getItem', 'setItem'] as const)(
    'ThemeProvider renders and switches in memory when localStorage %s throws',
    (failure) => {
      const fail = () => { throw new DOMException('Storage blocked', 'SecurityError'); };
      const spy = failure === 'getter'
        ? vi.spyOn(window, 'localStorage', 'get').mockImplementation(fail)
        : vi.spyOn(Storage.prototype, failure).mockImplementation(fail);
      let theme: ReturnType<typeof useTheme> | undefined;
      function Probe() {
        theme = useTheme();
        return <p>{theme.mode}:{theme.resolved}</p>;
      }
      try {
        const container = mount(
          <ThemeProvider defaultMode="light" darkMode="class">
            <Probe />
            <ThemeToggleButton label="Switch theme" />
          </ThemeProvider>,
        );
        expect(container.textContent).toContain('light:light');
        expect(document.documentElement.dataset.theme).toBe('light');
        act(() => theme!.setMode('dark'));
        expect(container.textContent).toContain('dark:dark');
        expect(document.documentElement.classList.contains('dark')).toBe(true);
        click(container.querySelector('button'));
        expect(container.textContent).toContain('light:light');
        expect(document.documentElement.dataset.theme).toBe('light');
        expect(document.documentElement.classList.contains('dark')).toBe(false);
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        document.documentElement.removeAttribute('data-theme');
        document.documentElement.classList.remove('dark');
      }
    },
  );

  it('useTheme throws outside a ThemeProvider', () => {
    function Probe() {
      useTheme();
      return null;
    }
    expect(() => renderToStaticMarkup(<Probe />)).toThrow(/ThemeProvider/);
  });

  it('ThemeToggleButton renders an accessible toggle', () => {
    const html = renderToStaticMarkup(
      <ThemeProvider defaultMode="light">
        <ThemeToggleButton label="Switch theme" />
      </ThemeProvider>,
    );
    expect(html).toContain('<button');
    expect(html).toContain('aria-label="Switch theme"');
    expect(html).toContain('data-mode="light"');
  });

  it('StatusPill maps status to a data attribute and label', () => {
    const html = renderToStaticMarkup(<StatusPill status="success">Healthy</StatusPill>);
    expect(html).toContain('data-status="success"');
    expect(html).toContain('Healthy');
  });

  it('ConfirmDialog renders nothing when closed', () => {
    const html = renderToStaticMarkup(
      <ConfirmDialog open={false} title="Delete" onConfirm={() => undefined} onCancel={() => undefined} />,
    );
    expect(html).toBe('');
  });

  it('ConfirmDialog renders a modal with labels when open', () => {
    const html = renderToStaticMarkup(
      <ConfirmDialog
        open
        title="Delete key"
        confirmLabel="Delete"
        cancelLabel="Keep"
        destructive
        onConfirm={() => undefined}
        onCancel={() => undefined}
      >
        This cannot be undone.
      </ConfirmDialog>,
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('Delete key');
    expect(html).toContain('Delete');
    expect(html).toContain('Keep');
    expect(html).toContain('This cannot be undone.');
  });

  it.each([
    [true, true, 'Sign in with SSO or use a local admin account.'],
    [false, true, 'Sign in with SSO to continue.'],
    [true, false, 'Sign in with your local admin account.'],
    [false, false, 'Sign-in is not configured.'],
  ])('LoginScreen standardizes copy for local=%s oidc=%s', (localEnabled, oidcEnabled, description) => {
    const html = renderToStaticMarkup(<LoginScreen service="af-test" localEnabled={localEnabled} oidcEnabled={oidcEnabled} onLocalLogin={() => undefined} onOidcLogin={() => undefined} error="Test error" />);
    expect(html).toContain(description);
    expect(html.includes('type="password"')).toBe(localEnabled);
    expect(html.includes('>Sign in with SSO</button>')).toBe(oidcEnabled);
    expect(html.includes('Local admin sign in')).toBe(localEnabled && oidcEnabled);
  });

  it('LoginScreen disables all actions while busy', () => {
    const container = mount(<LoginScreen service="af-test" localEnabled oidcEnabled busy onLocalLogin={() => undefined} onOidcLogin={() => undefined} error="Test error" />);
    for (const control of container.querySelectorAll('button, input')) expect(control.hasAttribute('disabled')).toBe(true);
  });

  it('LoginScreen renders the local form when OIDC is disabled', () => {
const html = renderToStaticMarkup(
<LoginScreen service="af-rsch" onLocalLogin={() => undefined} />,
);
expect(html).toContain('af-rsch');
expect(html).toContain('Sign in with your local admin account.');
expect(html).toContain('type="password"');
expect(html).not.toContain('Sign in with SSO');
expect(html).not.toContain('Local admin sign in');
});

it('LoginScreen hides the local form when no local handler is provided', () => {
const html = renderToStaticMarkup(
<LoginScreen service="af-wiki" oidcEnabled onOidcLogin={() => undefined} />,
);
expect(html).not.toContain('type="password"');
expect(html).not.toContain('Local admin sign in');
expect(html).toContain('Sign in with SSO');
});

it('LoginScreen shows the SSO button first with the local form collapsed by default', () => {
const html = renderToStaticMarkup(
<LoginScreen service="af-rsch" onLocalLogin={() => undefined} oidcEnabled onOidcLogin={() => undefined} />,
);
const ssoIndex = html.indexOf('Sign in with SSO');
const disclosureIndex = html.indexOf('Local admin sign in');
expect(ssoIndex).toBeGreaterThan(-1);
expect(disclosureIndex).toBeGreaterThan(ssoIndex);
expect(html).toContain('aria-expanded="false"');
expect(html).not.toContain('type="password"');
});

it('LoginScreen auto-expands the local form when an error is present', () => {
const html = renderToStaticMarkup(
<LoginScreen service="af-rsch" onLocalLogin={() => undefined} oidcEnabled onOidcLogin={() => undefined} error="Bad login" />,
);
expect(html).toContain('Bad login');
expect(html).toContain('aria-expanded="true"');
expect(html).toContain('type="password"');
});

it('LoginScreen expands the local form when Local admin sign in is clicked', () => {
const container = mount(
<LoginScreen service="af-rsch" onLocalLogin={() => undefined} oidcEnabled onOidcLogin={() => undefined} />,
);
const disclosure = Array.from(container.querySelectorAll('button')).find(
(button) => button.textContent === 'Local admin sign in',
);
expect(disclosure?.getAttribute('aria-expanded')).toBe('false');
expect(container.querySelector('input[type="password"]')).toBeNull();

click(disclosure ?? null);

expect(disclosure?.getAttribute('aria-expanded')).toBe('true');
expect(container.querySelector('input[type="password"]')).not.toBeNull();
expect(container.querySelector('input[autocomplete="username"]')).not.toBeNull();
});

it('LoginScreen applies explicit contrast classes to inputs and the SSO button', () => {
const html = renderToStaticMarkup(
<LoginScreen service="af-rsch" onLocalLogin={() => undefined} oidcEnabled onOidcLogin={() => undefined} error="Bad login" />,
);
const inputs = html.match(/<input[^>]*>/g) ?? [];
expect(inputs).toHaveLength(2);
for (const input of inputs) {
expect(input).toContain('text-af-dark-primary');
expect(input).toContain('dark:text-af-light-primary');
}
const sso = html.match(/<button[^>]*>Sign in with SSO<\/button>/)?.[0] ?? '';
for (const className of [
'bg-af-accent-filled',
'text-white',
'font-medium',
'hover:brightness-90',
'disabled:opacity-60',
]) {
expect(sso).toContain(className);
}
});

it('AppShell renders sidebar nav and a mobile bottom nav', () => {
    const html = renderToStaticMarkup(
      <AppShell
        items={[
          { id: 'home', label: 'Home', href: '/' },
          { id: 'search', label: 'Search' },
        ]}
        activeId="home"
      >
        <p>content</p>
      </AppShell>,
    );
    expect(html).toContain('Home');
    expect(html).toContain('Search');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('content');
  });

  it('AppShell renders built-in user pill, settings and sign-out in the sidebar footer', () => {
    const html = renderToStaticMarkup(
      <AppShell items={[{ id: 'home', label: 'Home', href: '/' }]} userLabel="Ada Lovelace" onOpenSettings={() => undefined} onLogout={() => undefined}>
        <p>content</p>
      </AppShell>,
    );
    expect(html).toContain('Ada Lovelace');
    expect(html).toContain('>A<');
    expect(html).toContain('aria-label="Settings"');
    expect(html).toContain('>Settings<');
    expect(html).toContain('aria-label="Sign out"');
    expect(html).toContain('>Sign out<');
  });

  it('AppShell honours a custom logoutLabel', () => {
    const html = renderToStaticMarkup(
      <AppShell
        items={[{ id: 'home', label: 'Home', href: '/' }]}
        userLabel="Ada"
        logoutLabel="Log out"
        onLogout={() => undefined}
      >
        <p>content</p>
      </AppShell>,
    );
    expect(html).toContain('aria-label="Log out"');
    expect(html).toContain('>Log out<');
    expect(html).not.toContain('>Sign out<');
  });

  it('AppShell renders compact footer controls when the sidebar is collapsed', () => {
    const html = renderToStaticMarkup(
      <AppShell
        items={[{ id: 'home', label: 'Home', href: '/' }]}
        collapsed
        userLabel="Ada Lovelace"
        onOpenSettings={() => undefined}
        onLogout={() => undefined}
      >
        <p>content</p>
      </AppShell>,
    );
    expect(html).toContain('data-collapsed="true"');
    expect(html).toContain('title="Ada Lovelace"');
    expect(html).toContain('title="Settings"');
    expect(html).toContain('title="Sign out"');
    expect(html).not.toContain('>Ada Lovelace<');
    expect(html).not.toContain('>Settings<');
    expect(html).not.toContain('>Sign out<');
  });

  it('AppShell omits built-in footer controls when no handlers or label are given', () => {
    const html = renderToStaticMarkup(
      <AppShell items={[{ id: 'home', label: 'Home', href: '/' }]}>
        <p>content</p>
      </AppShell>,
    );
    expect(html).not.toContain('aria-label="Settings"');
    expect(html).not.toContain('aria-label="Sign out"');
  });

  it('does not export deprecated dialogue symbols', () => {
    expect(Object.keys(uiExports).filter((name) => name.includes('Dialogue'))).toEqual([]);
  });
});

describe('UI primitives: Button, form fields, Tabs, RequestState, PageLayout', () => {
  it('Button renders primary, secondary, danger variants and handles busy/disabled/click', () => {
    const primary = renderToStaticMarkup(<Button variant="primary">Save</Button>);
    const secondary = renderToStaticMarkup(<Button variant="secondary">Cancel</Button>);
    const danger = renderToStaticMarkup(<Button variant="danger">Delete</Button>);

    expect(primary).toContain('<button');
    expect(primary).toContain('bg-af-accent-filled');
    expect(secondary).toContain('border-af-light-300');
    expect(danger).toContain('bg-af-status-danger');

    const busyHtml = renderToStaticMarkup(<Button busy>Saving</Button>);
    expect(busyHtml).toContain('disabled');
    expect(busyHtml).toContain('aria-busy="true"');
    expect(busyHtml).toContain('animate-spin');

    let clicks = 0;
    const container = mount(
      <>
        <Button onClick={() => { clicks += 1; }}>Active</Button>
        <Button disabled onClick={() => { clicks += 1; }}>Disabled</Button>
      </>,
    );
    const buttons = container.querySelectorAll('button');
    expect(buttons[1]?.hasAttribute('disabled')).toBe(true);
    click(buttons[0] ?? null);
    click(buttons[1] ?? null);
    expect(clicks).toBe(1);
  });

  it('Input links label, announces error, supports disabled and keyboard input', () => {
    const container = mount(
      <>
        <Input label="API Key" error="Key is required" defaultValue="" />
        <Input label="Locked" disabled defaultValue="abc" />
      </>,
    );
    const labels = container.querySelectorAll('label');
    const inputs = container.querySelectorAll('input');
    const alert = container.querySelector('[role="alert"]');

    expect(inputs[0]?.id).toBeTruthy();
    expect(labels[0]?.getAttribute('for')).toBe(inputs[0]?.id);
    expect(inputs[0]?.getAttribute('aria-invalid')).toBe('true');
    expect(alert?.textContent).toBe('Key is required');
    expect(alert?.id).toBeTruthy();
    expect(inputs[0]?.getAttribute('aria-describedby')).toContain(alert!.id);

    expect(inputs[1]?.hasAttribute('disabled')).toBe(true);
    act(() => {
      inputs[0]!.focus();
      inputs[0]!.value = 'secret-1';
      inputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(inputs[0]?.value).toBe('secret-1');
  });

  it('Select links label, announces error, supports disabled and keyboard/change selection', () => {
    let selected = 'a';
    const container = mount(
      <>
        <Select
          label="Role"
          error="Select a role"
          value={selected}
          onChange={(e) => { selected = e.target.value; }}
          options={[
            { value: 'a', label: 'Admin' },
            { value: 'u', label: 'User' },
          ]}
        />
        <Select label="Locked role" disabled options={[{ value: 'x', label: 'X' }]} />
      </>,
    );
    const labels = container.querySelectorAll('label');
    const selects = container.querySelectorAll('select');
    const alert = container.querySelector('[role="alert"]');

    expect(selects[0]?.id).toBeTruthy();
    expect(labels[0]?.getAttribute('for')).toBe(selects[0]?.id);
    expect(selects[0]?.getAttribute('aria-invalid')).toBe('true');
    expect(alert?.textContent).toBe('Select a role');
    expect(selects[0]?.getAttribute('aria-describedby')).toContain(alert!.id);
    expect(selects[1]?.hasAttribute('disabled')).toBe(true);

    act(() => {
      selects[0]!.value = 'u';
      selects[0]!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(selected).toBe('u');
  });

  it('Textarea links label, announces error, supports disabled and input', () => {
    const container = mount(
      <>
        <Textarea label="Notes" error="Too short" defaultValue="hi" />
        <Textarea label="Readonly" disabled defaultValue="locked" />
      </>,
    );
    const labels = container.querySelectorAll('label');
    const textareas = container.querySelectorAll('textarea');
    const alert = container.querySelector('[role="alert"]');

    expect(textareas[0]?.id).toBeTruthy();
    expect(labels[0]?.getAttribute('for')).toBe(textareas[0]?.id);
    expect(textareas[0]?.getAttribute('aria-invalid')).toBe('true');
    expect(alert?.textContent).toBe('Too short');
    expect(textareas[0]?.getAttribute('aria-describedby')).toContain(alert!.id);
    expect(textareas[1]?.hasAttribute('disabled')).toBe(true);

    act(() => {
      textareas[0]!.value = 'updated note';
      textareas[0]!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(textareas[0]?.value).toBe('updated note');
  });

  it('Switch links label, announces error, respects disabled, and toggles with Space/Enter', () => {
    const changes: boolean[] = [];
    const container = mount(
      <>
        <Switch
          label="Enable SSO"
          error="Must be enabled"
          defaultChecked={false}
          onCheckedChange={(next) => changes.push(next)}
        />
        <Switch label="Locked switch" disabled defaultChecked onCheckedChange={(next) => changes.push(next)} />
      </>,
    );
    const labels = container.querySelectorAll('label');
    const switches = container.querySelectorAll<HTMLButtonElement>('[role="switch"]');
    const alert = container.querySelector('[role="alert"]');

    expect(switches[0]?.id).toBeTruthy();
    expect(labels[0]?.getAttribute('for')).toBe(switches[0]?.id);
    expect(switches[0]?.getAttribute('aria-checked')).toBe('false');
    expect(switches[0]?.getAttribute('aria-invalid')).toBe('true');
    expect(alert?.textContent).toBe('Must be enabled');
    expect(switches[0]?.getAttribute('aria-describedby')).toContain(alert!.id);
    expect(switches[1]?.hasAttribute('disabled')).toBe(true);

    act(() => {
      switches[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    expect(switches[0]?.getAttribute('aria-checked')).toBe('true');

    act(() => {
      switches[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(switches[0]?.getAttribute('aria-checked')).toBe('false');

    act(() => {
      switches[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    expect(changes).toEqual([true, false]);
  });

  it('Tabs supports keyboard navigation (ArrowRight, ArrowLeft, Home, End) and disabled tabs', () => {
    const container = mount(
      <Tabs
        label="Sections"
        tabs={[
          { id: 'one', label: 'One', content: <p>Panel One</p> },
          { id: 'two', label: 'Two', content: <p>Panel Two</p>, disabled: true },
          { id: 'three', label: 'Three', content: <p>Panel Three</p> },
        ]}
      />,
    );
    const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(tabs).toHaveLength(3);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[1]?.hasAttribute('disabled')).toBe(true);
    expect(container.querySelector('[role="tabpanel"]')?.textContent).toBe('Panel One');

    act(() => {
      tabs[0]!.focus();
      tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    // Skips disabled tab 'two' and selects 'three'
    expect(tabs[2]?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tabs[2]);
    expect(container.querySelector('[role="tabpanel"]')?.textContent).toBe('Panel Three');

    act(() => {
      tabs[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');

    act(() => {
      tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(tabs[2]?.getAttribute('aria-selected')).toBe('true');

    act(() => {
      tabs[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
  });

  it('RequestState renders loading, empty, error with retry, no-access, and never shows a spinner after an error', () => {
    const loadingHtml = renderToStaticMarkup(<RequestState loading loadingLabel="Fetching…" />);
    expect(loadingHtml).toContain('role="status"');
    expect(loadingHtml).toContain('animate-spin');
    expect(loadingHtml).toContain('Fetching…');

    const emptyHtml = renderToStaticMarkup(<RequestState empty emptyTitle="No items" emptyDescription="Add one" />);
    expect(emptyHtml).toContain('No items');
    expect(emptyHtml).toContain('Add one');

    const noAccessHtml = renderToStaticMarkup(<RequestState noAccess />);
    expect(noAccessHtml).toContain('Access denied');

    let retried = 0;
    const container = mount(
      <RequestState loading error="Network failed" onRetry={() => { retried += 1; }} />,
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Network failed');
    expect(container.innerHTML).not.toContain('animate-spin');
    expect(container.querySelector('[data-spinner="true"]')).toBeNull();
    click(container.querySelector('button'));
    expect(retried).toBe(1);
  });

  it('PageLayout does not add a second margin/padding inside SuiteShell', () => {
    const html = renderToStaticMarkup(
      <PageLayout>
        <p>Body</p>
      </PageLayout>,
    );
    expect(html).not.toContain('px-4');
    expect(html).not.toContain('py-4');
    expect(html).not.toContain('md:px-6');
    expect(html).not.toContain('md:py-6');
  });

  it('FormField gives its child id and links hint via aria-describedby', () => {
    const container = mount(
      <FormField label="Username" hint="Letters and digits only">
        <input type="text" aria-describedby="extra-help" />
      </FormField>,
    );
    const label = container.querySelector('label');
    const input = container.querySelector('input');
    const hint = container.querySelector('p');

    expect(input?.id).toBeTruthy();
    expect(label?.getAttribute('for')).toBe(input?.id);
    expect(hint?.id).toBeTruthy();
    expect(hint?.textContent).toBe('Letters and digits only');
    expect(input?.getAttribute('aria-describedby')).toContain('extra-help');
    expect(input?.getAttribute('aria-describedby')).toContain(hint!.id);
    expect(input?.getAttribute('aria-invalid')).toBeNull();
  });

  it.each([
    { hint: 'Helpful hint' },
    { error: 'Invalid value' },
  ])('FormField leaves a wrapped input alone with htmlFor and %o', (feedback) => {
    const container = mount(
      <FormField label="Wrapped input" htmlFor="x" {...feedback}>
        <div>
          <input id="x" />
        </div>
      </FormField>,
    );
    const input = container.querySelector('input');
    const wrapper = input!.parentElement!;
    const label = container.querySelector('label');

    expect(container.querySelectorAll('[id="x"]')).toHaveLength(1);
    expect(label?.htmlFor).toBe('x');
    expect(label?.control).toBe(input);
    expect(wrapper.hasAttribute('id')).toBe(false);
    expect(wrapper.hasAttribute('aria-describedby')).toBe(false);
    expect(wrapper.hasAttribute('aria-invalid')).toBe(false);
    expect(input?.hasAttribute('aria-describedby')).toBe(false);
    expect(input?.hasAttribute('aria-invalid')).toBe(false);
    expect(container.querySelector('p')?.textContent).toBe(feedback.error ?? feedback.hint);
  });

  it('FormField links error via aria-describedby and sets aria-invalid on its child', () => {
    const container = mount(
      <FormField label="API Key" htmlFor="api-key-input" hint="Optional" error="Key is required">
        <input id="api-key-input" type="text" />
      </FormField>,
    );
    const label = container.querySelector('label');
    const input = container.querySelector('input');
    const alert = container.querySelector('[role="alert"]');

    expect(input?.id).toBe('api-key-input');
    expect(label?.getAttribute('for')).toBe('api-key-input');
    expect(input?.getAttribute('aria-invalid')).toBe('true');
    expect(alert?.id).toBeTruthy();
    expect(alert?.textContent).toBe('Key is required');
    expect(input?.getAttribute('aria-describedby')).toContain(alert!.id);
  });

  it('FormField with htmlFor links a plain input, select, textarea, or core Input/Select/Textarea without id', () => {
    const container = mount(
      <>
        <FormField label="Plain input" htmlFor="plain-in" error="Bad input">
          <input type="text" />
        </FormField>
        <FormField label="Plain select" htmlFor="plain-sel" hint="Pick one">
          <select>
            <option value="a">A</option>
          </select>
        </FormField>
        <FormField label="Plain textarea" htmlFor="plain-ta" error="Too short">
          <textarea />
        </FormField>
        <FormField label="Core input" htmlFor="core-in" error="Bad core input">
          <Input />
        </FormField>
        <FormField label="Core select" htmlFor="core-sel" hint="Pick core">
          <Select options={[{ value: 'a', label: 'A' }]} />
        </FormField>
        <FormField label="Core textarea" htmlFor="core-ta" error="Bad core notes">
          <Textarea />
        </FormField>
        <FormField label="Wrapped input" htmlFor="wrapped-in" error="Bad wrapped">
          <div>
            <input id="wrapped-in" />
          </div>
        </FormField>
      </>,
    );

    for (const id of ['plain-in', 'plain-sel', 'plain-ta', 'core-in', 'core-sel', 'core-ta', 'wrapped-in']) {
      expect(container.querySelectorAll(`[id="${id}"]`)).toHaveLength(1);
    }

    const plainInput = container.querySelector('#plain-in') as HTMLInputElement | null;
    expect(plainInput?.tagName).toBe('INPUT');
    expect(plainInput?.getAttribute('aria-invalid')).toBe('true');
    expect(plainInput?.getAttribute('aria-describedby')).toContain('plain-in-error');

    const plainSelect = container.querySelector('#plain-sel') as HTMLSelectElement | null;
    expect(plainSelect?.tagName).toBe('SELECT');
    expect(plainSelect?.getAttribute('aria-invalid')).toBeNull();
    expect(plainSelect?.getAttribute('aria-describedby')).toContain('plain-sel-hint');

    const plainTextarea = container.querySelector('#plain-ta') as HTMLTextAreaElement | null;
    expect(plainTextarea?.tagName).toBe('TEXTAREA');
    expect(plainTextarea?.getAttribute('aria-invalid')).toBe('true');
    expect(plainTextarea?.getAttribute('aria-describedby')).toContain('plain-ta-error');

    const coreInput = container.querySelector('#core-in') as HTMLInputElement | null;
    expect(coreInput?.tagName).toBe('INPUT');
    expect(coreInput?.getAttribute('aria-invalid')).toBe('true');
    expect(coreInput?.getAttribute('aria-describedby')).toContain('core-in-error');

    const coreSelect = container.querySelector('#core-sel') as HTMLSelectElement | null;
    expect(coreSelect?.tagName).toBe('SELECT');
    expect(coreSelect?.getAttribute('aria-invalid')).toBeNull();
    expect(coreSelect?.getAttribute('aria-describedby')).toContain('core-sel-hint');

    const coreTextarea = container.querySelector('#core-ta') as HTMLTextAreaElement | null;
    expect(coreTextarea?.tagName).toBe('TEXTAREA');
    expect(coreTextarea?.getAttribute('aria-invalid')).toBe('true');
    expect(coreTextarea?.getAttribute('aria-describedby')).toContain('core-ta-error');

    const wrappedInput = container.querySelector('#wrapped-in') as HTMLInputElement | null;
    const wrapper = wrappedInput?.parentElement;
    expect(wrapper?.tagName).toBe('DIV');
    expect(wrapper?.hasAttribute('id')).toBe(false);
    expect(wrapper?.hasAttribute('aria-describedby')).toBe(false);
    expect(wrapper?.hasAttribute('aria-invalid')).toBe(false);
  });
});