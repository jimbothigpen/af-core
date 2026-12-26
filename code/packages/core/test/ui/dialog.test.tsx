// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ConfirmDialog, Dialog, SecretOnceDialog } from '../../src/ui/index.js';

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

function pressKey(target: EventTarget, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('Dialog', () => {
  it('renders on a native <dialog> element, moves focus in, traps Tab/Shift+Tab in focus order, and makes background inactive', () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" data-testid="bg-btn" onClick={() => setOpen(true)}>
            Open dialog
          </button>
          <Dialog open={open} onClose={() => setOpen(false)} title="Keyboard dialog">
            <input aria-label="First input" />
            <button type="button">Middle action</button>
            <button type="button">Last action</button>
          </Dialog>
        </div>
      );
    }

    const container = mount(<Harness />);
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="bg-btn"]')!;
    act(() => {
      trigger.focus();
      trigger.click();
    });

    const dialog = container.querySelector('dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');

    // Background trigger is marked inactive while open
    expect(trigger.hasAttribute('inert')).toBe(true);
    expect(trigger.getAttribute('aria-hidden')).toBe('true');

    const input = dialog!.querySelector<HTMLInputElement>('input[aria-label="First input"]')!;
    const middleBtn = Array.from(dialog!.querySelectorAll('button')).find((b) => b.textContent === 'Middle action')!;
    const lastBtn = Array.from(dialog!.querySelectorAll('button')).find((b) => b.textContent === 'Last action')!;

    // Focus moved into the first focusable element
    expect(document.activeElement).toBe(input);

    // Tab wraps from last -> first, and Shift+Tab wraps from first -> last
    pressKey(document, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(lastBtn);

    pressKey(document, 'Tab');
    expect(document.activeElement).toBe(input);

    // Normal focus order inside dialog
    act(() => middleBtn.focus());
    expect(document.activeElement).toBe(middleBtn);

    // Programmatic focus outside dialog is pulled back inside
    act(() => {
      trigger.focus();
    });
    expect(dialog!.contains(document.activeElement)).toBe(true);
  });

  it('respects initialFocusRef when provided', () => {
    function Harness() {
      const [open, setOpen] = useState(true);
      const secondRef = useRef<HTMLButtonElement>(null);
      return (
        <Dialog open={open} onClose={() => setOpen(false)} title="Initial focus" initialFocusRef={secondRef}>
          <button type="button">First</button>
          <button type="button" ref={secondRef}>
            Second
          </button>
        </Dialog>
      );
    }

    const container = mount(<Harness />);
    const second = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Second')!;
    expect(document.activeElement).toBe(second);
  });

  it('closes on Escape and returns focus to the trigger', () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" data-testid="trigger" onClick={() => setOpen(true)}>
            Launch
          </button>
          <Dialog open={open} onClose={() => setOpen(false)} title="Escapable">
            <button type="button">Inside</button>
          </Dialog>
        </div>
      );
    }

    const container = mount(<Harness />);
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!;
    act(() => {
      trigger.focus();
      trigger.click();
    });

    expect(container.querySelector('dialog')).not.toBeNull();
    expect(document.activeElement).not.toBe(trigger);

    pressKey(document, 'Escape');

    expect(container.querySelector('dialog')).toBeNull();
    expect(trigger.hasAttribute('inert')).toBe(false);
    expect(trigger.getAttribute('aria-hidden')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('ConfirmDialog', () => {
  it('uses native <dialog>, closes on Escape, and returns focus on close', () => {
    const onConfirm = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" data-testid="delete-trigger" onClick={() => setOpen(true)}>
            Delete item
          </button>
          <ConfirmDialog
            open={open}
            title="Confirm delete"
            confirmLabel="Delete"
            cancelLabel="Keep"
            destructive
            onConfirm={() => {
              onConfirm();
              setOpen(false);
            }}
            onCancel={() => setOpen(false)}
          >
            Are you sure?
          </ConfirmDialog>
        </div>
      );
    }

    const container = mount(<Harness />);
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="delete-trigger"]')!;
    act(() => {
      trigger.focus();
      trigger.click();
    });

    const dialog = container.querySelector('dialog');
    expect(dialog).not.toBeNull();
    const keepBtn = Array.from(dialog!.querySelectorAll('button')).find((b) => b.textContent === 'Keep')!;
    const deleteBtn = Array.from(dialog!.querySelectorAll('button')).find((b) => b.textContent === 'Delete')!;
    expect(document.activeElement).toBe(keepBtn);

    pressKey(document, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(deleteBtn);

    pressKey(document, 'Escape');
    expect(container.querySelector('dialog')).toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('SecretOnceDialog', () => {
  it('shows the secret once with copy and confirm buttons, handles Escape and focus return, and removes secret after closing', async () => {
    const secretValue = 'af_live_secret_key_987654321';
    const onCopy = vi.fn();

    function Harness() {
      const [open, setOpen] = useState(false);
      const [secret, setSecret] = useState<string | null>(null);
      return (
        <div>
          <button
            type="button"
            data-testid="create-key"
            onClick={() => {
              setSecret(secretValue);
              setOpen(true);
            }}
          >
            Create key
          </button>
          <SecretOnceDialog
            open={open}
            secret={secret}
            title="New API key"
            onCopy={onCopy}
            onConfirm={() => {
              setOpen(false);
              setSecret(null);
            }}
          />
        </div>
      );
    }

    const container = mount(<Harness />);
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="create-key"]')!;
    act(() => {
      trigger.focus();
      trigger.click();
    });

    const dialog = container.querySelector('dialog');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain(secretValue);

    const copyBtn = Array.from(dialog!.querySelectorAll('button')).find((b) => b.textContent?.includes('Copy'))!;
    const confirmBtn = Array.from(dialog!.querySelectorAll('button')).find((b) => b.textContent?.includes('Done') || b.textContent?.includes('Confirm'))!;
    expect(copyBtn).toBeDefined();
    expect(confirmBtn).toBeDefined();
    expect(document.activeElement).toBe(copyBtn);

    await act(async () => {
      copyBtn.click();
    });
    expect(onCopy).toHaveBeenCalledWith(secretValue);

    // Tab wraps between copy and confirm
    pressKey(document, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(confirmBtn);
    pressKey(document, 'Tab');
    expect(document.activeElement).toBe(copyBtn);

    // Confirm closes and removes secret from DOM + returns focus
    act(() => {
      confirmBtn.click();
    });

    expect(container.querySelector('dialog')).toBeNull();
    expect(container.textContent).not.toContain(secretValue);
    expect(container.innerHTML).not.toContain(secretValue);
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on Escape and removes secret from DOM even if caller only toggles open', () => {
    const secretValue = 'af_live_secret_only_open_toggle';

    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <SecretOnceDialog
          open={open}
          secret={secretValue}
          title="One-time token"
          onConfirm={() => setOpen(false)}
        />
      );
    }

    const container = mount(<Harness />);
    expect(container.textContent).toContain(secretValue);

    pressKey(document, 'Escape');

    expect(container.querySelector('dialog')).toBeNull();
    expect(container.textContent).not.toContain(secretValue);
    expect(container.innerHTML).not.toContain(secretValue);
  });
});
