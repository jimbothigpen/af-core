/**
 * Shared chronological activity feed for `@agent-fabric/core/ui`.
 *
 * Groups entries by local calendar day (newest first), supports kind filtering,
 * text search, cursor-based "Load more" pagination, per-entry links/actions with
 * inline error reporting, and optional live updates over `EventSource`.
 */

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { cx } from './cx.js';
import {
  Button,
  EmptyState,
  Input,
  RequestState,
  Select,
  type ButtonVariant,
} from './primitives.js';

export interface ActivityLink {
  href: string;
  label: string;
}

export interface ActivityAction {
  id?: string;
  label: string;
  variant?: ButtonVariant;
  disabled?: boolean;
  onClick: (entry: ActivityEntry) => void | Promise<void>;
}

export interface ActivityEntry {
  id: string;
  time: string | number | Date;
  actor: string;
  title: string;
  kind: string;
  text?: string;
  link?: ActivityLink;
  actions?: readonly ActivityAction[];
}

export interface ActivityPage {
  entries: ActivityEntry[];
  nextCursor: string | null;
}

export interface ActivityListProps {
  load: (cursor: string | null) => Promise<ActivityPage>;
  eventSourceUrl?: string;
  /** Named SSE event types to subscribe to via `addEventListener`. Defaults to `['activity']` (in addition to `onmessage`). */
  eventTypes?: readonly string[];
  parseEvent?: (event: MessageEvent) => ActivityEntry | null;
  kinds?: readonly string[];
  emptyTitle?: ReactNode;
  emptyDescription?: ReactNode;
  className?: string;
}

const DEFAULT_EVENT_TYPES: readonly string[] = ['activity'];

interface DayGroup {
  key: string;
  label: string;
  entries: ActivityEntry[];
}

function toTimestamp(value: string | number | Date): number {
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

function localDayKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatDayLabel(date: Date): string {
  if (Number.isNaN(date.getTime())) return 'Unknown date';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(date);
}

function formatEntryTime(value: string | number | Date): {
  label: string;
  title: string;
  iso: string;
} {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    const raw = String(value);
    return { label: raw, title: raw, iso: raw };
  }
  return {
    label: new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(date),
    title: new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'medium' }).format(
      date,
    ),
    iso: date.toISOString(),
  };
}

function mergeEntries(existing: ActivityEntry[], incoming: ActivityEntry[]): ActivityEntry[] {
  const byId = new Map<string, ActivityEntry>();
  for (const item of existing) byId.set(item.id, item);
  for (const item of incoming) byId.set(item.id, item);
  return Array.from(byId.values()).sort((a, b) => toTimestamp(b.time) - toTimestamp(a.time));
}

function groupByDay(entries: readonly ActivityEntry[]): DayGroup[] {
  const groups = new Map<string, DayGroup>();
  for (const entry of entries) {
    const date = entry.time instanceof Date ? entry.time : new Date(entry.time);
    const key = Number.isNaN(date.getTime()) ? 'unknown' : localDayKey(date);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        label: formatDayLabel(date),
        entries: [],
      };
      groups.set(key, group);
    }
    group.entries.push(entry);
  }
  return Array.from(groups.values());
}

function defaultParseEvent(event: MessageEvent): ActivityEntry | null {
  try {
    const parsed = JSON.parse(String(event.data)) as Partial<ActivityEntry> | null;
    if (
      !parsed ||
      typeof parsed.id !== 'string' ||
      typeof parsed.actor !== 'string' ||
      typeof parsed.title !== 'string' ||
      typeof parsed.kind !== 'string' ||
      parsed.time === undefined
    ) {
      return null;
    }
    return parsed as ActivityEntry;
  } catch {
    return null;
  }
}

function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function ActivityList({
  load,
  eventSourceUrl,
  eventTypes,
  parseEvent = defaultParseEvent,
  kinds,
  emptyTitle = 'No activity yet',
  emptyDescription = 'Recent events will appear here.',
  className,
}: ActivityListProps): ReactNode {
  const [entries, setEntries] = useState<ActivityEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [selectedKind, setSelectedKind] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [pendingActionKey, setPendingActionKey] = useState<string | null>(null);
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});

  const loadRef = useRef(load);
  loadRef.current = load;
  const parseEventRef = useRef(parseEvent);
  parseEventRef.current = parseEvent;

  const fetchInitial = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setLoadMoreError(null);
    try {
      const page = await loadRef.current(null);
      setEntries(mergeEntries([], page.entries));
      setNextCursor(page.nextCursor);
    } catch (err) {
      setLoadError(toErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchInitial();
  }, [fetchInitial]);

  const eventTypesKey = (eventTypes ?? DEFAULT_EVENT_TYPES).join('\0');

  useEffect(() => {
    if (!eventSourceUrl || typeof EventSource === 'undefined') return;
    const source = new EventSource(eventSourceUrl);
    const handleMessage = (event: Event) => {
      const item = parseEventRef.current(event as MessageEvent);
      if (item) {
        setEntries((prev) => mergeEntries(prev, [item]));
      }
    };
    source.onmessage = handleMessage;
    const namedTypes = Array.from(
      new Set(eventTypesKey ? eventTypesKey.split('\0') : []),
    ).filter((type) => type.length > 0 && type !== 'message');
    if (typeof source.addEventListener === 'function') {
      for (const type of namedTypes) {
        source.addEventListener(type, handleMessage);
      }
    }
    return () => {
      if (typeof source.removeEventListener === 'function') {
        for (const type of namedTypes) {
          source.removeEventListener(type, handleMessage);
        }
      }
      source.onmessage = null;
      source.close();
    };
  }, [eventSourceUrl, eventTypesKey]);

  const handleLoadMore = async (): Promise<void> => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await loadRef.current(nextCursor);
      setEntries((prev) => mergeEntries(prev, page.entries));
      setNextCursor(page.nextCursor);
    } catch (err) {
      setLoadMoreError(toErrorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  };

  const handleAction = async (
    entry: ActivityEntry,
    action: ActivityAction,
    actionIndex: number,
  ): Promise<void> => {
    const key = `${entry.id}:${action.id ?? actionIndex}`;
    setPendingActionKey(key);
    setActionErrors((prev) => {
      if (!(entry.id in prev)) return prev;
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    try {
      await action.onClick(entry);
    } catch (err) {
      setActionErrors((prev) => ({
        ...prev,
        [entry.id]: toErrorMessage(err),
      }));
    } finally {
      setPendingActionKey((curr) => (curr === key ? null : curr));
    }
  };

  const availableKinds = useMemo(() => {
    const set = new Set<string>(kinds ?? []);
    for (const item of entries) {
      if (item.kind) set.add(item.kind);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [entries, kinds]);

  const filteredEntries = useMemo(() => {
    const normalizedQuery = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (selectedKind && entry.kind !== selectedKind) return false;
      if (!normalizedQuery) return true;
      const haystack = [entry.title, entry.actor, entry.kind, entry.text ?? '']
        .join(' ')
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [entries, selectedKind, searchQuery]);

  const groups = useMemo(() => groupByDay(filteredEntries), [filteredEntries]);
  const hasFilters = selectedKind !== '' || searchQuery.trim() !== '';

  return (
    <div
      data-component="activity-list"
      className={cx(
        'min-w-0 space-y-4 text-af-dark-primary dark:text-af-light-primary',
        className,
      )}
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <Input
            type="search"
            aria-label="Search activity"
            placeholder="Search activity…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>
        <div className="w-full sm:w-48">
          <Select
            aria-label="Filter by kind"
            value={selectedKind}
            onChange={(e) => setSelectedKind(e.target.value)}
            options={[
              { value: '', label: 'All kinds' },
              ...availableKinds.map((kind) => ({ value: kind, label: kind })),
            ]}
          />
        </div>
      </div>

      {loading ? (
        <RequestState loading loadingLabel="Loading activity…" />
      ) : loadError ? (
        <RequestState error={loadError} onRetry={() => void fetchInitial()} />
      ) : entries.length === 0 ? (
        <EmptyState title={emptyTitle} description={emptyDescription} />
      ) : filteredEntries.length === 0 ? (
        <EmptyState
          title="No matching activity"
          description="Try clearing the kind filter or search text."
          action={
            hasFilters ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSelectedKind('');
                  setSearchQuery('');
                }}
              >
                Clear filters
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-6">
          {groups.map((group) => (
            <section
              key={group.key}
              data-day={group.key}
              aria-label={group.label}
              className="space-y-2"
            >
              <h3 className="text-xs font-semibold uppercase tracking-wide text-af-dark-300 dark:text-af-light-300">
                {group.label}
              </h3>
              <ul className="divide-y divide-af-light-200 rounded-af border border-af-light-200 bg-af-light-secondary dark:divide-af-dark-200 dark:border-af-dark-200 dark:bg-af-dark-secondary">
                {group.entries.map((entry) => {
                  const time = formatEntryTime(entry.time);
                  const entryError = actionErrors[entry.id];
                  return (
                    <li
                      key={entry.id}
                      data-entry-id={entry.id}
                      className="min-w-0 space-y-2 px-4 py-3"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="break-words text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
                            {entry.title}
                          </span>
                          <span className="inline-flex items-center rounded-full border border-af-light-300 bg-af-light-100 px-2 py-0.5 text-xs font-medium text-af-dark-300 dark:border-af-dark-300 dark:bg-af-dark-100 dark:text-af-light-300">
                            {entry.kind}
                          </span>
                        </div>
                        <time
                          dateTime={time.iso}
                          title={time.title}
                          className="shrink-0 text-xs text-af-dark-300 dark:text-af-light-300"
                        >
                          {time.label}
                        </time>
                      </div>

                      <div className="break-words text-xs text-af-dark-300 dark:text-af-light-300">
                        {entry.actor}
                      </div>

                      {entry.text ? (
                        <p className="break-words text-sm text-af-dark-300 dark:text-af-light-300">
                          {entry.text}
                        </p>
                      ) : null}

                      {entry.link || (entry.actions && entry.actions.length > 0) ? (
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          {entry.link ? (
                            <a
                              href={entry.link.href}
                              className="text-xs font-medium text-af-accent-600 underline-offset-2 hover:underline dark:text-af-accent-400"
                            >
                              {entry.link.label}
                            </a>
                          ) : null}
                          {entry.actions?.map((action, idx) => {
                            const actionKey = `${entry.id}:${action.id ?? idx}`;
                            const isPending = pendingActionKey === actionKey;
                            return (
                              <Button
                                key={action.id ?? `${idx}-${action.label}`}
                                size="sm"
                                variant={action.variant ?? 'secondary'}
                                disabled={action.disabled || isPending}
                                onClick={() => void handleAction(entry, action, idx)}
                              >
                                {action.label}
                              </Button>
                            );
                          })}
                        </div>
                      ) : null}

                      {entryError ? (
                        <div
                          role="alert"
                          className="rounded-af border border-af-status-error/30 bg-af-status-error/10 px-3 py-1.5 text-xs text-af-status-error"
                        >
                          {entryError}
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}

      {loadMoreError ? (
        <div
          role="alert"
          className="rounded-af border border-af-status-error/30 bg-af-status-error/10 px-3 py-2 text-sm text-af-status-error"
        >
          {loadMoreError}
        </div>
      ) : null}

      {nextCursor ? (
        <div className="flex justify-center">
          <Button
            variant="secondary"
            size="sm"
            disabled={loadingMore}
            onClick={() => void handleLoadMore()}
          >
            {loadingMore ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
