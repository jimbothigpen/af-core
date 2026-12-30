// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toaster, dismissToast, toast } from '../../src/ui/index.js';
import { ServiceDocument } from '../../src/next/document.js';

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => dismissToast());
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function render(node: ReactNode): void {
  act(() => root.render(node));
}

function items(): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-toast]'));
}

function shown(): [string | undefined, string | null | undefined][] {
  return items().map((item) => [item.dataset.variant, item.querySelector('[data-toast-message]')?.textContent]);
}

describe('toast and Toaster', () => {
  it('renders an empty polite live region before any toast', () => {
    render(<Toaster />);
    const region = container.querySelector('[role="status"]')!;
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(items()).toEqual([]);
  });

  it('shows toast() and each variant helper in call order', () => {
    render(<Toaster />);
    act(() => {
      toast('plain');
      toast.success('saved');
      toast.error('failed');
      toast.info('note');
      toast('chosen', { variant: 'success' });
    });
    expect(shown()).toEqual([
      ['info', 'plain'],
      ['success', 'saved'],
      ['error', 'failed'],
      ['info', 'note'],
      ['success', 'chosen'],
    ]);
  });

  it('shows a toast raised before the Toaster mounted', () => {
    toast('early');
    render(<Toaster />);
    expect(shown()).toEqual([['info', 'early']]);
  });

  it('dismisses one toast by id, then all of them', () => {
    render(<Toaster />);
    let first = '';
    act(() => {
      first = toast('one');
      toast('two');
      toast('three');
    });
    act(() => dismissToast(first));
    expect(shown().map(([, message]) => message)).toEqual(['two', 'three']);
    act(() => dismissToast());
    expect(items()).toEqual([]);
  });

  it('dismisses from the close button', () => {
    render(<Toaster />);
    act(() => void toast.error('failed'));
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss notification"]')!;
    expect(button.type).toBe('button');
    act(() => button.click());
    expect(items()).toEqual([]);
  });

  it('removes a toast after its duration and keeps one with duration 0', () => {
    render(<Toaster />);
    act(() => {
      toast('default');
      toast('short', { duration: 100 });
      toast('sticky', { duration: 0 });
    });
    act(() => vi.advanceTimersByTime(100));
    expect(shown().map(([, message]) => message)).toEqual(['default', 'sticky']);
    act(() => vi.advanceTimersByTime(3900));
    expect(shown().map(([, message]) => message)).toEqual(['sticky']);
    act(() => vi.advanceTimersByTime(60_000));
    expect(shown().map(([, message]) => message)).toEqual(['sticky']);
  });

  it('replaces a toast that reuses an id and restarts its timer', () => {
    render(<Toaster />);
    act(() => void toast('saving', { id: 'save', duration: 100 }));
    act(() => vi.advanceTimersByTime(60));
    act(() => void toast.success('saved', { id: 'save', duration: 100 }));
    act(() => vi.advanceTimersByTime(60));
    expect(shown()).toEqual([['success', 'saved']]);
    act(() => vi.advanceTimersByTime(40));
    expect(items()).toEqual([]);
  });

  it('stores nothing on the server, where state would be shared between requests', () => {
    vi.stubGlobal('window', undefined);
    try {
      toast('server');
    } finally {
      vi.unstubAllGlobals();
    }
    render(<Toaster />);
    expect(items()).toEqual([]);
  });
});

describe('ServiceDocument', () => {
  it('server-renders the Toaster live region after the children', () => {
    const html = renderToStaticMarkup(
      <ServiceDocument>
        <main>hello</main>
      </ServiceDocument>,
    );
    expect(html).toMatch(/<main>hello<\/main><div[^>]*role="status"[^>]*aria-live="polite"/);
  });

  it('shows toasts raised by a page', () => {
    const doc = ServiceDocument({ children: <main>hello</main> }) as ReactElement<{
      children: ReactElement<{ children: ReactElement }>;
    }>;
    render(doc.props.children.props.children);
    act(() => void toast.success('saved'));
    expect(shown()).toEqual([['success', 'saved']]);
  });
});
