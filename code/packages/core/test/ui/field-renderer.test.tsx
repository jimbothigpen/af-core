// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { defineSettings } from '../../src/config/index.js';
import { FieldRenderer, type FieldRendererTestResult } from '../../src/ui/index.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactNode): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

function setInputValue(
  input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    input instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : input instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

describe('FieldRenderer', () => {
  const schema = defineSettings({
    endpoint: {
      type: 'string',
      default: 'https://api.example.com',
      description: 'Base URL for the service',
    },
    maxConcurrency: {
      type: 'number',
      default: 4,
      description: 'Maximum parallel workers',
    },
    enabled: {
      type: 'boolean',
      default: true,
      description: 'Enable background scraping',
    },
    mode: {
      type: 'string',
      default: 'fast',
      description: 'Execution mode',
    },
    apiKey: {
      type: 'string',
      secret: true,
      description: 'Service API key',
    },
    webhookSecret: {
      type: 'string',
      secret: true,
      description: 'Optional webhook signing secret',
    },
  });

  const fieldOptions = {
    mode: {
      type: 'choice' as const,
      label: 'Mode',
      options: [
        { value: 'fast', label: 'Fast' },
        { value: 'accurate', label: 'Accurate' },
      ],
    },
  };

  it('renders string, number, boolean, choice, and secret fields from defineSettings', () => {
    const container = mount(
      <FieldRenderer
        schema={schema}
        fieldOptions={fieldOptions}
        values={{
          endpoint: 'https://custom.example.com',
          maxConcurrency: 8,
          enabled: false,
          mode: 'accurate',
          apiKey: '********',
          webhookSecret: '',
        }}
      />,
    );

    const endpointInput = container.querySelector<HTMLInputElement>('input[name="endpoint"]')!;
    expect(endpointInput).not.toBeNull();
    expect(endpointInput.type).toBe('text');
    expect(endpointInput.value).toBe('https://custom.example.com');

    const numberInput = container.querySelector<HTMLInputElement>('input[name="maxConcurrency"]')!;
    expect(numberInput).not.toBeNull();
    expect(numberInput.type).toBe('number');
    expect(numberInput.value).toBe('8');

    const switchBtn = container.querySelector<HTMLButtonElement>('button[role="switch"][name="enabled"]')!;
    expect(switchBtn).not.toBeNull();
    expect(switchBtn.getAttribute('aria-checked')).toBe('false');

    const selectEl = container.querySelector<HTMLSelectElement>('select[name="mode"]')!;
    expect(selectEl).not.toBeNull();
    expect(selectEl.value).toBe('accurate');
    expect(Array.from(selectEl.options).map((o) => o.value)).toEqual(['fast', 'accurate']);

    const apiKeyInput = container.querySelector<HTMLInputElement>('input[name="apiKey"]')!;
    expect(apiKeyInput).not.toBeNull();
    expect(apiKeyInput.type).toBe('password');
    expect(apiKeyInput.value).toBe('');

    const apiKeyStatus = container.querySelector('[data-field="apiKey"] [data-secret-status]')!;
    expect(apiKeyStatus.textContent).toBe('set');

    const webhookStatus = container.querySelector('[data-field="webhookSecret"] [data-secret-status]')!;
    expect(webhookStatus.textContent).toBe('not set');
  });

  it('updates string, number, boolean, and choice values and omits unchanged secrets on save', async () => {
    const onSave = vi.fn();
    const container = mount(
      <FieldRenderer
        schema={schema}
        fieldOptions={fieldOptions}
        values={{
          endpoint: 'https://initial.example.com',
          maxConcurrency: 4,
          enabled: true,
          mode: 'fast',
          apiKey: '********',
          webhookSecret: undefined,
        }}
        onSave={onSave}
      />,
    );

    act(() => {
      setInputValue(container.querySelector<HTMLInputElement>('input[name="endpoint"]')!, 'https://next.example.com');
      setInputValue(container.querySelector<HTMLInputElement>('input[name="maxConcurrency"]')!, '12');
      container.querySelector<HTMLButtonElement>('button[role="switch"][name="enabled"]')!.click();
      setInputValue(container.querySelector<HTMLSelectElement>('select[name="mode"]')!, 'accurate');
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(saved).toEqual({
      endpoint: 'https://next.example.com',
      maxConcurrency: 12,
      enabled: false,
      mode: 'accurate',
    });
    expect('apiKey' in saved).toBe(false);
    expect('webhookSecret' in saved).toBe(false);
  });

  it('sends a secret only when changed or cleared via the separate clear button', async () => {
    const onSave = vi.fn();
    const container = mount(
      <FieldRenderer
        schema={schema}
        fieldOptions={fieldOptions}
        values={{
          apiKey: '********',
          webhookSecret: '',
        }}
        onSave={onSave}
      />,
    );

    // Clear apiKey via separate button -> status becomes 'not set' and apiKey: null is sent
    const clearApiKeyBtn = container.querySelector<HTMLButtonElement>(
      '[data-field="apiKey"] button[data-action="clear-secret"]',
    )!;
    expect(clearApiKeyBtn.disabled).toBe(false);

    act(() => {
      clearApiKeyBtn.click();
    });

    expect(container.querySelector('[data-field="apiKey"] [data-secret-status]')?.textContent).toBe('not set');

    // Enter a new value for webhookSecret
    act(() => {
      setInputValue(container.querySelector<HTMLInputElement>('input[name="webhookSecret"]')!, 'whsec_new_123');
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(saved.apiKey).toBeNull();
    expect(saved.webhookSecret).toBe('whsec_new_123');
  });

  it('shows a Test button when onTest is provided and renders {ok, message} result', async () => {
    const onTest = vi.fn<(values: Record<string, unknown>) => Promise<FieldRendererTestResult>>(async () => ({
      ok: true,
      message: 'Connection verified in 42ms',
    }));

    const container = mount(
      <FieldRenderer
        schema={schema}
        fieldOptions={fieldOptions}
        values={{
          endpoint: 'https://test.example.com',
          apiKey: '********',
        }}
        onTest={onTest}
      />,
    );

    const testBtn = container.querySelector<HTMLButtonElement>('button[data-action="test-settings"]')!;
    expect(testBtn).not.toBeNull();
    expect(testBtn.textContent).toContain('Test');

    await act(async () => {
      testBtn.click();
    });

    expect(onTest).toHaveBeenCalledTimes(1);
    const testedValues = onTest.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(testedValues.endpoint).toBe('https://test.example.com');
    expect('apiKey' in testedValues).toBe(false);

    const resultEl = container.querySelector('[data-test-result="ok"]')!;
    expect(resultEl).not.toBeNull();
    expect(resultEl.textContent).toContain('Connection verified in 42ms');

    // Now test failure result
    onTest.mockResolvedValueOnce({ ok: false, message: 'HTTP 401 Unauthorized' });
    await act(async () => {
      testBtn.click();
    });

    const failEl = container.querySelector('[data-test-result="error"]')!;
    expect(failEl).not.toBeNull();
    expect(failEl.textContent).toContain('HTTP 401 Unauthorized');
  });

  it('omits Test button when onTest is not provided', () => {
    const container = mount(<FieldRenderer schema={schema} fieldOptions={fieldOptions} />);
    expect(container.querySelector('button[data-action="test-settings"]')).toBeNull();
  });

  it('parses ConfigManager boolean strings ("false", "0", "no", "off") as unchecked', () => {
    const boolSchema = defineSettings({
      enabled: { type: 'boolean', default: true },
    });
    const cFalse = mount(<FieldRenderer schema={boolSchema} values={{ enabled: 'false' }} />);
    const swFalse = cFalse.querySelector('button[role="switch"]')!;
    expect(swFalse.getAttribute('aria-checked')).toBe('false');

    const cYes = mount(<FieldRenderer schema={boolSchema} values={{ enabled: 'yes' }} />);
    const swYes = cYes.querySelector('button[role="switch"]')!;
    expect(swYes.getAttribute('aria-checked')).toBe('true');
  });

  it('does not reset draft when parent passes a new values object with same content on onChange', async () => {
    const textSchema = defineSettings({
      host: { type: 'string' },
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let current: Record<string, unknown> = { host: '' };
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      const renderParent = () => {
        act(() => {
          root.render(
            <FieldRenderer
              schema={textSchema}
              values={{ ...current }}
              onChange={(next) => {
                current = next;
                renderParent();
              }}
            />,
          );
        });
      };
      renderParent();

      const input = container.querySelector('input[name="host"]') as HTMLInputElement;
      await act(async () => {
        setInputValue(input, 'a');
      });
      await act(async () => {
        setInputValue(input, 'ab');
      });
      await act(async () => {
        setInputValue(input, 'abc');
      });
      expect(input.value).toBe('abc');
      expect(
        errorSpy.mock.calls.some((args) => String(args[0]).includes('Cannot update a component')),
      ).toBe(false);

      act(() => root.unmount());
      container.remove();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('sends null for cleared number/json fields, displays save errors with role=alert, and clears secrets on save', async () => {
    const s = defineSettings({
      port: { type: 'int' },
      meta: { type: 'json' },
      token: { type: 'string', secret: true },
      choiceField: { type: 'choice', options: ['a', 'b'] },
    });
    const onSave = vi
      .fn()
      .mockRejectedValueOnce(new Error('Save failed'))
      .mockResolvedValueOnce(undefined);

    const container = mount(
      <FieldRenderer
        schema={s}
        values={{ port: 8080, meta: { x: 1 }, token: '********', choiceField: 'a' }}
        onSave={onSave}
      />,
    );

    const portInput = container.querySelector('input[name="port"]') as HTMLInputElement;
    const metaArea = container.querySelector('textarea[name="meta"]') as HTMLTextAreaElement;
    const secretInput = container.querySelector('input[name="token"]') as HTMLInputElement;

    await act(async () => {
      setInputValue(portInput, '');
      setInputValue(metaArea, '');
      setInputValue(secretInput, 'new-secret');
    });

    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Save failed');
    expect(secretInput.value).toBe('new-secret');
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ port: null, meta: null, token: 'new-secret' }),
    );

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(secretInput.value).toBe('');
  });

  it('does not reset typed draft when inline object values prop has identical deep content', async () => {
    const s = defineSettings({
      name: { type: 'string', label: 'Name' },
      d: { type: 'json', label: 'Data' },
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<FieldRenderer schema={s} values={{ name: 'x', d: { a: 1 } }} />);
    });
    const nameInput = host.querySelector('input[name="name"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(nameInput, 'typed-value');
    });
    await act(async () => {
      root.render(<FieldRenderer schema={s} values={{ name: 'x', d: { a: 1 } }} />);
    });
    expect((host.querySelector('input[name="name"]') as HTMLInputElement).value).toBe('typed-value');
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('preserves typed secrets and unformatted JSON when parent echoes onChange payload back into values', async () => {
    const s = defineSettings({
      name: { type: 'string', label: 'Name' },
      token: { type: 'secret', label: 'Token' },
      meta: { type: 'json', label: 'Meta' },
    });
    const latestValues: Array<Record<string, unknown>> = [];

    function ControlledWrapper() {
      const [val, setVal] = React.useState<Record<string, unknown>>({
        name: 'init',
        meta: { a: 1 },
      });
      return (
        <FieldRenderer
          schema={s}
          values={val}
          onChange={(next) => {
            latestValues.push(next);
            setVal(next);
          }}
        />
      );
    }

    const container = mount(<ControlledWrapper />);
    const tokenInput = container.querySelector('input[name="token"]') as HTMLInputElement;
    const nameInput = container.querySelector('input[name="name"]') as HTMLInputElement;
    const metaArea = container.querySelector('textarea[name="meta"]') as HTMLTextAreaElement;

    await act(async () => {
      setInputValue(tokenInput, 'my-secret');
    });
    expect((container.querySelector('input[name="token"]') as HTMLInputElement).value).toBe('my-secret');

    await act(async () => {
      setInputValue(nameInput, 'updated');
    });
    expect((container.querySelector('input[name="token"]') as HTMLInputElement).value).toBe('my-secret');
    expect(latestValues[latestValues.length - 1]).toEqual(
      expect.objectContaining({ name: 'updated', token: 'my-secret' }),
    );

    await act(async () => {
      setInputValue(metaArea, '{"a":1} ');
    });
    expect((container.querySelector('textarea[name="meta"]') as HTMLTextAreaElement).value).toBe('{"a":1} ');
  });
});
