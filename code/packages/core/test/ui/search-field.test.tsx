// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SearchField, useSearchParam } from '../../src/ui/index.js';

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  window.history.replaceState(null, '', '/users');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});
function type(value: string) {
  const input = container.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function tick(ms = 300) { act(() => vi.advanceTimersByTime(ms)); }

describe('SearchField', () => {
  it('debounces with the default delay and keeps the latest text', () => {
    const search = vi.fn();
    act(() => root.render(<SearchField label="Search users" onSearch={search} />));
    type('a');
    tick(200);
    type('ada');
    tick(299);
    expect(search).not.toHaveBeenCalled();
    tick(1);
    expect(search).toHaveBeenCalledExactlyOnceWith('ada', expect.any(AbortSignal));
  });

  it('supports a custom delay, clear button and Escape with focus retained', () => {
    const search = vi.fn();
    act(() => root.render(<SearchField label="Search users" delayMs={10} onSearch={search} />));
    type('ada');
    tick(10);
    const input = container.querySelector('input')!;
    const clear = container.querySelector('button')!;
    expect(clear.type).toBe('button');
    expect(clear.getAttribute('aria-label')).toBe('Clear Search users');
    act(() => { clear.focus(); clear.click(); });
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    tick(10);
    expect(search.mock.calls.at(-1)?.[0]).toBe('');
    type('grace');
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    tick(10);
    expect(input.value).toBe('');
    expect(search.mock.calls.at(-1)?.[0]).toBe('');
  });

  it('reads deep links, preserves other URL parts and reacts to Back/Forward', () => {
    window.history.replaceState({ retained: true }, '', '/users?keep=1&name=ada#directory');
    const search = vi.fn();
    function Page() {
      const query = useSearchParam('name');
      return <><SearchField label="Users" queryParam="name" onSearch={search} /><output>{query}</output></>;
    }
    act(() => root.render(<Page />));
    expect(container.querySelector('input')!.value).toBe('ada');
    tick();
    expect(search.mock.calls[0]![0]).toBe('ada');
    type('grace & co');
    tick();
    expect(new URL(window.location.href).searchParams.get('name')).toBe('grace & co');
    expect(window.location.search).toContain('keep=1');
    expect(window.location.hash).toBe('#directory');
    expect(window.history.state).toEqual({ retained: true });
    expect(container.querySelector('output')!.textContent).toBe('grace & co');
    act(() => {
      window.history.replaceState(null, '', '/users?name=ada');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(container.querySelector('input')!.value).toBe('ada');
    tick();
    expect(search.mock.calls.at(-1)?.[0]).toBe('ada');
    act(() => container.querySelector('button')!.click());
    tick();
    expect(window.location.search).toBe('');
  });

  it('aborts old work immediately and only the latest cooperative response is shown', async () => {
    const pending: { signal: AbortSignal; resolve: () => void }[] = [];
    function Page() {
      const [result, setResult] = useState('');
      return <><SearchField label="Users" onSearch={(query, signal) => new Promise<void>((resolve) => {
        pending.push({ signal, resolve: () => { if (!signal.aborted) setResult(query); resolve(); } });
      })} /><output>{result}</output></>;
    }
    act(() => root.render(<Page />));
    type('old');
    tick();
    type('new');
    expect(pending[0]!.signal.aborted).toBe(true);
    tick();
    await act(async () => { pending[1]!.resolve(); pending[0]!.resolve(); });
    expect(container.querySelector('output')!.textContent).toBe('new');
    act(() => root.unmount());
    expect(pending[1]!.signal.aborted).toBe(true);
    root = createRoot(container);
  });

  it('supports external values and opting out of URL sync', () => {
    const search = vi.fn();
    act(() => root.render(<SearchField value="initial" label="Users" queryParam={null} onSearch={search} />));
    tick();
    expect(search.mock.calls.at(-1)?.[0]).toBe('initial');
    act(() => root.render(<SearchField value="updated" label="Users" queryParam={null} onSearch={search} />));
    tick();
    expect(container.querySelector('input')!.value).toBe('updated');
    expect(window.location.search).toBe('');
  });

  it('has a linked screen-reader label, live result count and Input token colours', () => {
    act(() => root.render(<SearchField label="Search users" placeholder="Name" resultCount={0} onSearch={() => undefined} />));
    const input = container.querySelector('input')!;
    expect(container.querySelector('label')!.htmlFor).toBe(input.id);
    expect(container.querySelector('label')!.className).toContain('sr-only');
    expect(input.type).toBe('search');
    expect(input.placeholder).toBe('Name');
    expect(input.className).toContain('bg-af-light');
    expect(input.className).toContain('dark:bg-af-dark');
    expect(input.className).toContain('focus-visible:');
    expect(container.querySelector('[role="status"]')!.textContent).toBe('0 results');
    expect(container.querySelector('[role="status"]')!.getAttribute('aria-live')).toBe('polite');
  });
});
