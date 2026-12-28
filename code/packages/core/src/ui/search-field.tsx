'use client';

import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { Button, Input } from './primitives.js';

const searchEvent = 'af-search-param-change';

function subscribe(listener: () => void): () => void {
  window.addEventListener('popstate', listener);
  window.addEventListener(searchEvent, listener);
  return () => {
    window.removeEventListener('popstate', listener);
    window.removeEventListener(searchEvent, listener);
  };
}

export function useSearchParam(queryParam: string | null = 'q'): string {
  return useSyncExternalStore(
    subscribe,
    () => queryParam === null ? '' : new URLSearchParams(window.location.search).get(queryParam) ?? '',
    () => '',
  );
}

export interface SearchFieldProps {
  value?: string;
  onSearch(value: string, signal: AbortSignal): void | Promise<void>;
  placeholder?: string;
  label: string;
  queryParam?: string | null;
  delayMs?: number;
  resultCount?: number;
}

export function SearchField({
  value,
  onSearch,
  placeholder,
  label,
  queryParam = 'q',
  delayMs = 300,
  resultCount,
}: SearchFieldProps): ReactNode {
  const id = useId();
  const addressValue = useSearchParam(queryParam);
  const [text, setText] = useState(value ?? addressValue);
  const callback = useRef(onSearch);
  callback.current = onSearch;
  const active = useRef<AbortController | null>(null);
  const first = useRef(true);
  const latestText = useRef(text);
  latestText.current = text;

  useEffect(() => {
    const next = value ?? addressValue;
    if (next !== latestText.current) {
      active.current?.abort();
      setText(next);
    }
  }, [value, addressValue]);

  useEffect(() => {
    if (first.current && text === '') {
      first.current = false;
      return;
    }
    first.current = false;
    const controller = new AbortController();
    active.current = controller;
    const timer = window.setTimeout(() => {
      if (queryParam !== null) {
        const url = new URL(window.location.href);
        if ((url.searchParams.get(queryParam) ?? '') !== text) {
          if (text) url.searchParams.set(queryParam, text);
          else url.searchParams.delete(queryParam);
          window.history.pushState(window.history.state, '', url);
          window.dispatchEvent(new Event(searchEvent));
        }
      }
      void callback.current(text, controller.signal);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [text, queryParam, delayMs]);

  const change = (next: string): void => {
    active.current?.abort();
    setText(next);
  };
  const clear = (): void => {
    change('');
    document.getElementById(id)?.focus();
  };

  return (
    <div data-component="search-field" className="space-y-1">
      <label htmlFor={id} className="sr-only">{label}</label>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          type="search"
          value={text}
          placeholder={placeholder}
          onChange={(event) => change(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              clear();
            }
          }}
        />
        <Button type="button" variant="secondary" aria-label={`Clear ${label}`} onClick={clear}>Clear</Button>
      </div>
      {resultCount !== undefined ? (
        <p role="status" aria-live="polite" aria-atomic="true" className="text-sm text-af-dark-300 dark:text-af-light-300">
          {resultCount} {resultCount === 1 ? 'result' : 'results'}
        </p>
      ) : null}
    </div>
  );
}
