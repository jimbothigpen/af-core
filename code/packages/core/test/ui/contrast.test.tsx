import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppShell } from '../../src/ui/app-shell.js';
import { AssistantChat } from '../../src/ui/assistant-chat.js';
import { ConfigAssistantPanel } from '../../src/ui/config-assistant-panel.js';
import { ConfirmDialog } from '../../src/ui/confirm-dialog.js';
import {
  GenerativeWidgetView,
  createGenerativeWidgetRegistry,
  type GenerativeWidget,
} from '../../src/ui/generative-widget-registry.js';
import { SettingsDialogue } from '../../src/ui/settings-dialogue.js';
import { SplitWorkspace } from '../../src/ui/split-workspace.js';
import { ThemeProvider } from '../../src/ui/theme-provider.js';

import { afColors } from '../../src/tailwind/tokens.js';
import { Button } from '../../src/ui/primitives.js';
import { LoginScreen } from '../../src/ui/login-screen.js';

function luminance(hex: string): number {
  const channels = hex.slice(1).match(/../g)!.map((channel) => {
    const value = parseInt(channel, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

function buttonColors(tag: string, theme: 'light' | 'dark', hover: boolean): string[] {
  const colors: Record<string, string> = { white: '#ffffff' };
  for (const [group, entries] of Object.entries(afColors)) {
    for (const [name, value] of Object.entries(entries)) colors[`af-${group}-${name}`] = value;
  }
  const resolved: Record<string, string> = {};
  const classes = tag.match(/class="([^"]+)"/)![1]!.split(/\s+/);
  for (const prefix of ['', 'hover:', 'dark:', 'dark:hover:']) {
    if (prefix.includes('dark:') && theme !== 'dark') continue;
    if (prefix.includes('hover:') && !hover) continue;
    for (const className of classes) {
      if (!className.startsWith(prefix)) continue;
      const utility = className.slice(prefix.length);
      const match = /^(bg|text)-(.+)$/.exec(utility);
      if (match && colors[match[2]!]) resolved[match[1]!] = colors[match[2]!]!;
    }
  }
  expect(resolved.bg).toBeDefined();
  expect(resolved.text).toBeDefined();
  return [resolved.bg!, resolved.text!];
}

const filledButtons = [
  ...(['primary', 'secondary', 'danger'] as const).map((variant) => ({
    name: variant,
    html: renderToStaticMarkup(<Button variant={variant}>{variant}</Button>),
  })),
  { name: 'local login', html: renderToStaticMarkup(<LoginScreen service="Test" onLocalLogin={() => undefined} />) },
  { name: 'SSO login and disclosure', html: renderToStaticMarkup(<LoginScreen service="Test" oidcEnabled onOidcLogin={() => undefined} onLocalLogin={() => undefined} />) },
];

describe('filled button WCAG AA contrast', () => {
  it('no component puts light text on the bright accent or error colour', () => {
    const dir = new URL('../../src/ui/', import.meta.url);
    const bright = /["'`][^"'`]*(?<![\w:-])bg-af-(?:accent-[56]00|status-error)(?![\w/-])[^"'`]*text-(?:white|af-light-primary)/;
    const found = readdirSync(dir).filter((name) => name.endsWith('.tsx') && bright.test(readFileSync(new URL(name, dir), 'utf8')));
    expect(found).toEqual([]);
  });

  for (const theme of ['light', 'dark'] as const) {
    for (const hover of [false, true]) {
      for (const { name, html } of filledButtons) {
        it(`${name}, ${theme}, ${hover ? 'hover' : 'rest'} has contrast >= 4.5`, () => {
          const buttons = html.match(/<button\b[^>]*>/g)!;
          expect(buttons.length).toBeGreaterThan(0);
          for (const tag of buttons) {
            const [background, foreground] = buttonColors(tag, theme, hover).map(luminance);
            const ratio = (Math.max(background!, foreground!) + 0.05) / (Math.min(background!, foreground!) + 0.05);
            expect(ratio).toBeGreaterThanOrEqual(4.5);
          }
        });
      }
    }
  }
});

const CONTRAST = ['text-af-dark-primary', 'dark:text-af-light-primary'] as const;
const MUTED = ['text-af-dark-300', 'dark:text-af-light-300'] as const;

function expectClasses(html: string, classes: readonly string[]): void {
  for (const className of classes) expect(html).toContain(className);
}

function tagWith(html: string, marker: string): string {
  const pattern = new RegExp(`<[a-z]+[^>]*${marker}[^>]*>`);
  return html.match(pattern)?.[0] ?? '';
}

describe('dark-mode contrast classes', () => {
  it('SettingsDialogue dialog and built-in tabs set explicit text colours', () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <SettingsDialogue open onClose={() => undefined} />
      </ThemeProvider>,
    );

    expectClasses(tagWith(html, 'role="dialog"'), CONTRAST);
    expectClasses(html, MUTED);
  });

  it('ConfirmDialog container, title, body, and cancel button set explicit text colours', () => {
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

    expectClasses(tagWith(html, 'role="dialog"'), CONTRAST);
    expectClasses(html, MUTED);
    expectClasses(tagWith(html, '>Keep</button>'), CONTRAST);
  });

  it('ConfigAssistantPanel sets contrast on its containers and inputs', () => {
    const html = renderToStaticMarkup(
      <ConfigAssistantPanel
        config={{
          toPublicEntries: () => [{ key: 'search.limit', value: '10', isSecret: false }],
        }}
      />,
    );

    expectClasses(tagWith(html, 'data-panel="config-assistant"'), CONTRAST);
    expectClasses(tagWith(html, 'aria-label="Settings request"'), CONTRAST);
    expectClasses(html, MUTED);
  });

  it('AppShell sets contrast on the sidebar, mobile nav, and header', () => {
    const html = renderToStaticMarkup(
      <AppShell
        items={[{ id: 'home', label: 'Home', href: '/' }]}
        userLabel="Ada Lovelace"
        onOpenSettings={() => undefined}
        onLogout={() => undefined}
      >
        <p>content</p>
      </AppShell>,
    );

    expectClasses(html.match(/<aside[^>]*>/)?.[0] ?? '', CONTRAST);
    expectClasses(html.match(/<nav[^>]*md:hidden[^>]*>/)?.[0] ?? '', CONTRAST);
    expectClasses(html.match(/<header[^>]*>/)?.[0] ?? '', CONTRAST);
    expectClasses(html, MUTED);
  });

  it('AssistantChat sets contrast on the pane, title, and textarea', () => {
    const html = renderToStaticMarkup(
      <AssistantChat greeting="Hi there" stream={async function* () {}} />,
    );

    expectClasses(tagWith(html, 'data-component="assistant-chat"'), CONTRAST);
    expectClasses(tagWith(html, 'aria-label="Message"'), CONTRAST);
  });

  it('every built-in generative widget renderer sets explicit text colours', () => {
    const registry = createGenerativeWidgetRegistry();
    const widgets: GenerativeWidget[] = [
      { kind: 'card', title: 'Card', body: 'body', footer: 'footer' },
      { kind: 'table', columns: ['a'], rows: [[1]] },
      { kind: 'chart', data: [{ label: 'x', value: 2 }] },
      { kind: 'form', fields: [{ name: 'n', label: 'Name' }] },
      { kind: 'confirm', title: 'Sure?', message: 'message' },
    ];

    for (const widget of widgets) {
      const html = renderToStaticMarkup(<>{registry.render(widget, {})}</>);
      expectClasses(html, CONTRAST);
    }

    for (const kind of ['card', 'chart', 'form', 'confirm'] as const) {
      const widget = widgets.find((entry) => entry.kind === kind)!;
      const html = renderToStaticMarkup(<>{registry.render(widget, {})}</>);
      expectClasses(html, MUTED);
    }
  });

  it('GenerativeWidgetView wrapper sets explicit text colours', () => {
    const html = renderToStaticMarkup(
      <GenerativeWidgetView widget={{ kind: 'card', title: 'Card' }} />,
    );
    expectClasses(tagWith(html, 'data-widget="card"'), CONTRAST);
  });

  it('SplitWorkspace sets explicit text colours on the layout and canvas', () => {
    const html = renderToStaticMarkup(
      <SplitWorkspace chat={<span>chat</span>} canvas={<span>canvas</span>} />,
    );

    expectClasses(tagWith(html, 'data-component="split-workspace"'), CONTRAST);
    expectClasses(tagWith(html, 'aria-label="Workspace"'), CONTRAST);
  });
});