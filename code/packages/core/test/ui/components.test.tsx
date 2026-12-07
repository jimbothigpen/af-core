import { describe, expect, it } from 'vitest';
import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AppShell,
  ConfirmDialog,
  LoginScreen,
  SettingsDialogue,
  StatusPill,
  ThemeProvider,
  ThemeToggleButton,
  defaultSettingsTabs,
  useTheme,
} from '../../src/ui/index.js';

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

  it('LoginScreen renders a local form and an optional SSO button', () => {
    const html = renderToStaticMarkup(
      <LoginScreen service="af-rsch" onLocalLogin={() => undefined} oidcEnabled onOidcLogin={() => undefined} error="Bad login" />,
    );
    expect(html).toContain('af-rsch');
    expect(html).toContain('Sign in to continue.');
    expect(html).toContain('Bad login');
    expect(html).toContain('Sign in with SSO');
    expect(html).toContain('type="password"');
  });

  it('LoginScreen hides the local form when no handler is provided', () => {
    const html = renderToStaticMarkup(
      <LoginScreen service="af-wiki" oidcEnabled onOidcLogin={() => undefined} />,
    );
    expect(html).not.toContain('type="password"');
    expect(html).toContain('Sign in with SSO');
  });

  it('LoginScreen applies explicit contrast classes to inputs and the SSO button', () => {
    const html = renderToStaticMarkup(
      <LoginScreen service="af-rsch" onLocalLogin={() => undefined} oidcEnabled onOidcLogin={() => undefined} />,
    );
    const inputs = html.match(/<input[^>]*>/g) ?? [];
    expect(inputs).toHaveLength(2);
    for (const input of inputs) {
      expect(input).toContain('text-af-dark-primary');
      expect(input).toContain('dark:text-af-light-primary');
    }
    const sso = html.match(/<button[^>]*>Sign in with SSO<\/button>/)?.[0] ?? '';
    for (const className of [
      'bg-af-light-primary',
      'text-af-dark-primary',
      'font-medium',
      'dark:bg-af-dark-primary',
      'dark:text-af-light-primary',
      'hover:bg-af-light-secondary',
      'dark:hover:bg-af-dark-secondary',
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
        header="af-rsch"
      >
        <p>content</p>
      </AppShell>,
    );
    expect(html).toContain('af-rsch');
    expect(html).toContain('Home');
    expect(html).toContain('Search');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('content');
  });

  it('AppShell renders built-in user pill, settings and sign-out in the sidebar footer', () => {
    const html = renderToStaticMarkup(
      <AppShell items={[{ id: 'home', label: 'Home', href: '/' }]} header="af-rsch" userLabel="Ada Lovelace" onOpenSettings={() => undefined} onLogout={() => undefined}>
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

  it('AppShell honours a custom logoutLabel and composes with sidebarFooter', () => {
    const html = renderToStaticMarkup(
      <AppShell
        items={[{ id: 'home', label: 'Home', href: '/' }]}
        header="af-rsch"
        userLabel="Ada"
        logoutLabel="Log out"
        onLogout={() => undefined}
        sidebarFooter={<span>v0.1.1</span>}
      >
        <p>content</p>
      </AppShell>,
    );
    expect(html).toContain('aria-label="Log out"');
    expect(html).toContain('>Log out<');
    expect(html).not.toContain('>Sign out<');
    expect(html).toContain('v0.1.1');
  });

  it('AppShell renders compact footer controls when the sidebar is collapsed', () => {
    const html = renderToStaticMarkup(
      <AppShell
        items={[{ id: 'home', label: 'Home', href: '/' }]}
        header="af-rsch"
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
      <AppShell items={[{ id: 'home', label: 'Home', href: '/' }]} header="af-rsch">
        <p>content</p>
      </AppShell>,
    );
    expect(html).not.toContain('aria-label="Settings"');
    expect(html).not.toContain('aria-label="Sign out"');
  });

  it('SettingsDialogue renders the built-in tabs by default', () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <SettingsDialogue open onClose={() => undefined} />
      </ThemeProvider>,
    );
    for (const label of ['Appearance', 'API Keys', 'Audit Log', 'Models &amp; Providers', 'Config Assistant']) {
      expect(html).toContain(label);
    }
  });

  it('SettingsDialogue renders custom tabs and honours the default tab', () => {
    const tabs = [
      { id: 'one', label: 'One', content: <p>first</p> },
      { id: 'two', label: 'Two', content: <p>second</p> },
    ];
    const html = renderToStaticMarkup(
      <SettingsDialogue open onClose={() => undefined} tabs={tabs} defaultTabId="two" />,
    );
    expect(html).toContain('One');
    expect(html).toContain('second');
    expect(html).not.toContain('first');
  });

  it('defaultSettingsTabs returns the five built-ins', () => {
    const tabs = defaultSettingsTabs();
    expect(tabs).toHaveLength(5);
    expect(tabs.map((tab) => tab.id)).toEqual(['appearance', 'apiKeys', 'auditLog', 'models', 'configAssistant']);
    expect(tabs.every((tab) => isValidElement(tab.content))).toBe(true);
  });
});