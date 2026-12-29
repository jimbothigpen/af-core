// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  ActivityList,
  type ActivityEntry,
  type ActivityPage,
} from '../../src/ui/index.js';
import { createSseResponse } from '../../src/agent/sse.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactNode, widthPx?: number): HTMLDivElement {
  const container = document.createElement('div');
  if (widthPx !== undefined) {
    container.style.width = `${widthPx}px`;
    container.style.maxWidth = `${widthPx}px`;
  }
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  descriptor?.set?.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function findButton(root: ParentNode, text: string): HTMLButtonElement {
  const btn = Array.from(root.querySelectorAll('button')).find((el) => el.textContent?.trim() === text);
  if (!btn) throw new Error(`Button "${text}" not found`);
  return btn;
}

function queryButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll('button')).find((el) => el.textContent?.trim() === text);
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ActivityList', () => {
  it('groups entries by local day across midnight and sorts newest first without a table', async () => {
    const beforeMidnight = new Date(2026, 11, 27, 23, 55, 0);
    const earlierSameDay = new Date(2026, 11, 27, 18, 10, 0);
    const afterMidnight = new Date(2026, 11, 28, 0, 5, 0);

    const load = vi.fn(async (): Promise<ActivityPage> => ({
      entries: [
        {
          id: 'e-old',
          time: earlierSameDay,
          actor: 'bob',
          title: 'Archived note',
          kind: 'archive',
        },
        {
          id: 'e-new',
          time: afterMidnight,
          actor: 'alice',
          title: 'Published Architecture',
          kind: 'publish',
          text: 'Revision 4 is live.',
          link: { href: '/pages/architecture', label: 'Open page' },
        },
        {
          id: 'e-mid',
          time: beforeMidnight,
          actor: 'carol',
          title: 'Updated Glossary',
          kind: 'edit',
        },
      ],
      nextCursor: null,
    }));

    const container = mount(<ActivityList load={load} />);
    await flushAsync();

    expect(container.querySelector('table')).toBeNull();

    const groups = Array.from(container.querySelectorAll('[data-day]'));
    expect(groups.map((g) => g.getAttribute('data-day'))).toEqual(['2026-12-28', '2026-12-27']);

    const day28Items = Array.from(groups[0]!.querySelectorAll('[data-entry-id]'));
    expect(day28Items.map((el) => el.getAttribute('data-entry-id'))).toEqual(['e-new']);
    expect(day28Items[0]!.textContent).toContain('Published Architecture');
    expect(day28Items[0]!.textContent).toContain('alice');
    expect(day28Items[0]!.textContent).toContain('Revision 4 is live.');
    const link = day28Items[0]!.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/pages/architecture');
    expect(link?.textContent).toContain('Open page');

    const day27Items = Array.from(groups[1]!.querySelectorAll('[data-entry-id]'));
    expect(day27Items.map((el) => el.getAttribute('data-entry-id'))).toEqual(['e-mid', 'e-old']);
  });

  it('filters by kind and text search', async () => {
    const load = vi.fn(async (): Promise<ActivityPage> => ({
      entries: [
        {
          id: '1',
          time: '2026-12-28T10:00:00.000Z',
          actor: 'alice',
          title: 'Created memory',
          kind: 'create',
          text: 'Quarterly goals',
        },
        {
          id: '2',
          time: '2026-12-28T09:00:00.000Z',
          actor: 'bob',
          title: 'Deleted draft',
          kind: 'delete',
          text: 'Old scratchpad',
        },
        {
          id: '3',
          time: '2026-12-28T08:00:00.000Z',
          actor: 'alice',
          title: 'Updated profile',
          kind: 'create',
          text: 'Avatar changed',
        },
      ],
      nextCursor: null,
    }));

    const container = mount(<ActivityList load={load} />);
    await flushAsync();

    const kindSelect = container.querySelector('select') as HTMLSelectElement;
    expect(kindSelect).toBeTruthy();

    act(() => {
      setSelectValue(kindSelect, 'delete');
    });
    let ids = Array.from(container.querySelectorAll('[data-entry-id]')).map((el) =>
      el.getAttribute('data-entry-id'),
    );
    expect(ids).toEqual(['2']);

    act(() => {
      setSelectValue(kindSelect, '');
    });
    const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement;
    expect(searchInput).toBeTruthy();

    act(() => {
      setInputValue(searchInput, 'quarterly');
    });
    ids = Array.from(container.querySelectorAll('[data-entry-id]')).map((el) =>
      el.getAttribute('data-entry-id'),
    );
    expect(ids).toEqual(['1']);

    act(() => {
      setInputValue(searchInput, 'no-such-match');
    });
    expect(container.querySelectorAll('[data-entry-id]')).toHaveLength(0);
    const clearBtn = findButton(container, 'Clear filters');
    act(() => {
      clearBtn.click();
    });
    expect(container.querySelectorAll('[data-entry-id]')).toHaveLength(3);
  });

  it('pages with load(cursor) and handles load more errors without losing entries', async () => {
    let failSecond = true;
    const load = vi.fn(async (cursor: string | null): Promise<ActivityPage> => {
      if (!cursor) {
        return {
          entries: [
            {
              id: 'p1',
              time: new Date(2026, 11, 28, 12, 0),
              actor: 'alice',
              title: 'First page item',
              kind: 'edit',
            },
          ],
          nextCursor: 'cur-2',
        };
      }
      if (failSecond) {
        throw new Error('Page 2 failed');
      }
      return {
        entries: [
          {
            id: 'p2',
            time: new Date(2026, 11, 28, 11, 0),
            actor: 'bob',
            title: 'Second page item',
            kind: 'edit',
          },
        ],
        nextCursor: null,
      };
    });

    const container = mount(<ActivityList load={load} />);
    await flushAsync();

    expect(load).toHaveBeenCalledWith(null);
    expect(container.querySelectorAll('[data-entry-id]')).toHaveLength(1);

    const loadMoreBtn = findButton(container, 'Load more');
    act(() => {
      loadMoreBtn.click();
    });
    await flushAsync();

    expect(load).toHaveBeenCalledWith('cur-2');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Page 2 failed');
    expect(container.querySelectorAll('[data-entry-id]')).toHaveLength(1);

    failSecond = false;
    act(() => {
      findButton(container, 'Load more').click();
    });
    await flushAsync();

    expect(container.querySelectorAll('[data-entry-id]')).toHaveLength(2);
    expect(queryButton(container, 'Load more')).toBeUndefined();
  });

  it('shows an inline error when an entry action rejects', async () => {
    const onRetrySync = vi.fn(async () => {
      throw new Error('Upstream unavailable');
    });

    const load = vi.fn(async (): Promise<ActivityPage> => ({
      entries: [
        {
          id: 'err-1',
          time: new Date(2026, 11, 28, 9, 30),
          actor: 'system',
          title: 'Sync failed',
          kind: 'sync',
          actions: [
            {
              label: 'Retry sync',
              variant: 'danger',
              onClick: onRetrySync,
            },
          ],
        },
      ],
      nextCursor: null,
    }));

    const container = mount(<ActivityList load={load} />);
    await flushAsync();

    const actionBtn = findButton(container, 'Retry sync');
    act(() => {
      actionBtn.click();
    });
    await flushAsync();

    expect(onRetrySync).toHaveBeenCalledTimes(1);
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Upstream unavailable');
  });

  it('shows empty state and initial load error state with retry', async () => {
    let shouldFail = true;
    const load = vi.fn(async (): Promise<ActivityPage> => {
      if (shouldFail) throw new Error('Network down');
      return { entries: [], nextCursor: null };
    });

    const container = mount(<ActivityList load={load} emptyTitle="No events recorded" />);
    await flushAsync();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Network down');

    shouldFail = false;
    act(() => {
      findButton(container, 'Retry').click();
    });
    await flushAsync();

    expect(container.textContent).toContain('No events recorded');
  });

  it('subscribes to optional EventSource address for live updates and closes on unmount', async () => {
    const instances: Array<{
      url: string;
      onmessage: ((event: MessageEvent) => void) | null;
      close: ReturnType<typeof vi.fn>;
    }> = [];

    class FakeEventSource {
      url: string;
      onmessage: ((event: MessageEvent) => void) | null = null;
      close = vi.fn();
      constructor(url: string) {
        this.url = url;
        instances.push(this);
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource);

    const load = vi.fn(async (): Promise<ActivityPage> => ({
      entries: [
        {
          id: 'initial',
          time: new Date(2026, 11, 28, 10, 0),
          actor: 'alice',
          title: 'Initial item',
          kind: 'edit',
        },
      ],
      nextCursor: null,
    }));

    const container = mount(<ActivityList load={load} eventSourceUrl="/events/activity" />);
    await flushAsync();

    expect(instances).toHaveLength(1);
    expect(instances[0]!.url).toBe('/events/activity');

    const liveEntry: ActivityEntry = {
      id: 'live-1',
      time: new Date(2026, 11, 28, 10, 5).toISOString(),
      actor: 'bob',
      title: 'Live item',
      kind: 'create',
    };

    act(() => {
      instances[0]!.onmessage?.(new MessageEvent('message', { data: JSON.stringify(liveEntry) }));
    });

    const ids = Array.from(container.querySelectorAll('[data-entry-id]')).map((el) =>
      el.getAttribute('data-entry-id'),
    );
    expect(ids).toEqual(['live-1', 'initial']);

    const { root } = mounted.pop()!;
    act(() => root.unmount());
    container.remove();
    expect(instances[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('receives default named "activity" and unnamed SSE frames emitted by createSseResponse', async () => {
    class SseEventSource extends EventTarget {
      url: string;
      onmessage: ((event: MessageEvent) => void) | null = null;
      close = vi.fn();
      constructor(url: string) {
        super();
        this.url = url;
        instances.push(this);
      }
    }

    const instances: SseEventSource[] = [];
    vi.stubGlobal('EventSource', SseEventSource);

    const namedEntry: ActivityEntry = {
      id: 'sse-activity-1',
      time: new Date(2026, 11, 28, 10, 10).toISOString(),
      actor: 'alice',
      title: 'Named activity event',
      kind: 'create',
    };
    const unnamedEntry: ActivityEntry = {
      id: 'sse-message-1',
      time: new Date(2026, 11, 28, 10, 5).toISOString(),
      actor: 'bob',
      title: 'Unnamed message event',
      kind: 'edit',
    };

    async function* frames() {
      yield { event: 'activity', data: JSON.stringify(namedEntry) };
      yield { data: JSON.stringify(unnamedEntry) };
    }

    const rawSse = await createSseResponse(frames(), { heartbeatMs: 0 }).text();

    const load = vi.fn(async (): Promise<ActivityPage> => ({
      entries: [],
      nextCursor: null,
    }));

    const container = mount(<ActivityList load={load} eventSourceUrl="/events/activity" />);
    await flushAsync();

    expect(instances).toHaveLength(1);
    const source = instances[0]!;

    act(() => {
      for (const block of rawSse.split('\n\n')) {
        if (!block.trim()) continue;
        let eventName = 'message';
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice('event:'.length).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trimStart());
        }
        const ev = new MessageEvent(eventName, { data: dataLines.join('\n') });
        if (eventName === 'message') {
          source.onmessage?.(ev);
        }
        source.dispatchEvent(ev);
      }
    });

    const ids = Array.from(container.querySelectorAll('[data-entry-id]')).map((el) =>
      el.getAttribute('data-entry-id'),
    );
    expect(ids).toEqual(['sse-activity-1', 'sse-message-1']);
  });

  it('receives custom named SSE frames (e.g. task.claimed) from createSseResponse via eventTypes', async () => {
    class SseEventSource extends EventTarget {
      url: string;
      onmessage: ((event: MessageEvent) => void) | null = null;
      close = vi.fn();
      removeEventListener = vi.fn(EventTarget.prototype.removeEventListener);
      constructor(url: string) {
        super();
        this.url = url;
        instances.push(this);
      }
    }

    const instances: SseEventSource[] = [];
    vi.stubGlobal('EventSource', SseEventSource);

    async function* frames() {
      yield {
        event: 'task.claimed',
        data: JSON.stringify({
          taskId: 't-42',
          agent: 'wrk-1',
          at: new Date(2026, 11, 28, 11, 0).toISOString(),
          title: 'Claimed task t-42',
        }),
      };
      yield {
        event: 'task.ignored',
        data: JSON.stringify({
          taskId: 't-99',
          agent: 'wrk-2',
          at: new Date(2026, 11, 28, 11, 1).toISOString(),
          title: 'Should not be subscribed',
        }),
      };
    }

    const rawSse = await createSseResponse(frames(), { heartbeatMs: 0 }).text();

    const load = vi.fn(async (): Promise<ActivityPage> => ({
      entries: [],
      nextCursor: null,
    }));

    const parseEvent = (event: MessageEvent): ActivityEntry | null => {
      const payload = JSON.parse(String(event.data)) as {
        taskId: string;
        agent: string;
        at: string;
        title: string;
      };
      return {
        id: `${event.type}:${payload.taskId}`,
        time: payload.at,
        actor: payload.agent,
        title: payload.title,
        kind: event.type,
      };
    };

    const container = mount(
      <ActivityList
        load={load}
        eventSourceUrl="/events/tasks"
        eventTypes={['task.claimed']}
        parseEvent={parseEvent}
      />,
    );
    await flushAsync();

    expect(instances).toHaveLength(1);
    const source = instances[0]!;

    act(() => {
      for (const block of rawSse.split('\n\n')) {
        if (!block.trim()) continue;
        let eventName = 'message';
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice('event:'.length).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trimStart());
        }
        const ev = new MessageEvent(eventName, { data: dataLines.join('\n') });
        if (eventName === 'message') {
          source.onmessage?.(ev);
        }
        source.dispatchEvent(ev);
      }
    });

    const ids = Array.from(container.querySelectorAll('[data-entry-id]')).map((el) =>
      el.getAttribute('data-entry-id'),
    );
    expect(ids).toEqual(['task.claimed:t-42']);

    const { root } = mounted.pop()!;
    act(() => root.unmount());
    container.remove();
    expect(source.removeEventListener).toHaveBeenCalledWith('task.claimed', expect.any(Function));
    expect(source.close).toHaveBeenCalledTimes(1);
  });

  it('renders cleanly at 390 px width without horizontal overflow or table markup', async () => {
    const load = vi.fn(async (): Promise<ActivityPage> => ({
      entries: [
        {
          id: 'mobile-1',
          time: new Date(2026, 11, 28, 14, 0),
          actor: 'avery-long-service-account-name@example.org',
          title: 'Synchronized a very long document title that must wrap cleanly at 390 px',
          kind: 'sync',
          text: 'Additional details that should wrap without overflowing the 390 px container.',
          link: { href: '/items/1', label: 'View details' },
          actions: [{ label: 'Acknowledge', onClick: () => undefined }],
        },
      ],
      nextCursor: 'next',
    }));

    const container = mount(<ActivityList load={load} />, 390);
    await flushAsync();

    const rootEl = container.querySelector('[data-component="activity-list"]') as HTMLElement;
    expect(rootEl).toBeTruthy();
    expect(container.querySelector('table')).toBeNull();
    expect(rootEl.scrollWidth).toBeLessThanOrEqual(rootEl.clientWidth);
  });
});
