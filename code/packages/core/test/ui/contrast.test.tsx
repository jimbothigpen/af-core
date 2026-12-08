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
        header="af-rsch"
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