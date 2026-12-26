import { describe, expect, it, vi } from 'vitest';

import {
  exportSpansFailOpen,
  getTelemetryConfig,
  newSpanId,
  newTraceId,
  withTelemetrySpan,
} from '../../src/otel/index.js';

describe('getTelemetryConfig', () => {
  it('defaults serviceName to af-service and disables when endpoint is absent', () => {
    const cfg = getTelemetryConfig({});
    expect(cfg).toEqual({
      enabled: false,
      endpoint: '',
      headers: {},
      serviceName: 'af-service',
    });

    const customDefault = getTelemetryConfig({}, 'af-custom');
    expect(customDefault.serviceName).toBe('af-custom');
  });

  it('parses JSON headers and respects OTEL_SERVICE_NAME', () => {
    const cfg = getTelemetryConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test/api/public/otel///',
      OTEL_EXPORTER_OTLP_HEADERS: JSON.stringify({
        Authorization: 'Basic secret123',
        'x-tenant': 't1',
      }),
      OTEL_SERVICE_NAME: 'my-worker',
    });

    expect(cfg).toEqual({
      enabled: true,
      endpoint: 'https://otel.example.test/api/public/otel',
      headers: {
        Authorization: 'Basic secret123',
        'x-tenant': 't1',
      },
      serviceName: 'my-worker',
    });
  });

  it('parses comma-separated key=value headers including values with =', () => {
    const cfg = getTelemetryConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test',
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Basic dXNlcjpwYXNz==, x-env = staging',
    });

    expect(cfg.enabled).toBe(true);
    expect(cfg.headers).toEqual({
      Authorization: 'Basic dXNlcjpwYXNz==',
      'x-env': 'staging',
    });
  });

  it('can be explicitly disabled even when endpoint is configured', () => {
    const cfg = getTelemetryConfig({
      OTEL_ENABLED: 'false',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test',
    });
    expect(cfg.enabled).toBe(false);
  });
});

describe('exportSpansFailOpen', () => {
  const sampleSpan = {
    traceId: newTraceId(),
    spanId: newSpanId(),
    name: 'db.query',
    startTimeUnixNano: '1000000',
    endTimeUnixNano: '2000000',
    attributes: { rows: 3, ok: true, ratio: 0.5, tag: 'test' },
    statusCode: 1 as const,
  };

  it('exports OTLP payload with custom serviceName and default scope.name', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(null, { status: 200 });
    });

    await exportSpansFailOpen([sampleSpan], {
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test/otel',
        OTEL_SERVICE_NAME: 'af-demo',
        OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=super-secret-value',
      },
      fetchImpl,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://otel.example.test/otel/v1/traces');
    const body = JSON.parse(calls[0]!.init!.body as string);
    expect(body.resourceSpans[0].resource.attributes[0]).toEqual({
      key: 'service.name',
      value: { stringValue: 'af-demo' },
    });
    expect(body.resourceSpans[0].scopeSpans[0].scope.name).toBe('af-demo');
    expect(body.resourceSpans[0].scopeSpans[0].spans[0].attributes).toEqual([
      { key: 'rows', value: { intValue: '3' } },
      { key: 'ok', value: { boolValue: true } },
      { key: 'ratio', value: { doubleValue: 0.5 } },
      { key: 'tag', value: { stringValue: 'test' } },
    ]);
  });

  it('never throws on network failure or timeout and never leaks header secrets in logs', async () => {
    const warnings: string[] = [];
    const secretHeaderValue = 'secret-token-xyz-999';

    // Network rejection containing secret value
    await expect(
      exportSpansFailOpen([sampleSpan], {
        env: {
          OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test',
          OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${secretHeaderValue}`,
        },
        fetchImpl: vi.fn(async () => {
          throw new Error(`connect failed using Bearer ${secretHeaderValue}`);
        }),
        logger: (msg) => warnings.push(msg),
      }),
    ).resolves.toBeUndefined();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('OTLP telemetry export fail-open:');
    expect(warnings[0]).not.toContain(secretHeaderValue);

    // Timeout abort
    const timeoutWarnings: string[] = [];
    await expect(
      exportSpansFailOpen([sampleSpan], {
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test' },
        timeoutMs: 10,
        fetchImpl: vi.fn((_url, init) => {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new Error('Aborted due to timeout'));
            });
          });
        }),
        logger: { warn: (msg) => timeoutWarnings.push(msg) },
      }),
    ).resolves.toBeUndefined();

    expect(timeoutWarnings).toHaveLength(1);
    expect(timeoutWarnings[0]).toContain('Aborted due to timeout');
  });

  it.each([
    { attributeAllowList: undefined },
    { attributeAllowList: ['password', 'http.request.header.authorization', 'apiKey', 'sessionToken', 'safe'] },
  ])(
    'redacts sensitive attribute keys with allow list $attributeAllowList', async ({ attributeAllowList }) => {
      const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
        const payload = JSON.parse(init!.body as string);
        expect(payload.resourceSpans[0].scopeSpans[0].spans[0].attributes).toEqual([
          { key: 'password', value: { stringValue: '[REDACTED]' } },
          { key: 'http.request.header.authorization', value: { stringValue: '[REDACTED]' } },
          { key: 'apiKey', value: { stringValue: '[REDACTED]' } },
          { key: 'sessionToken', value: { stringValue: '[REDACTED]' } },
          { key: 'safe', value: { stringValue: 'hello' } },
        ]);
        return new Response(null, { status: 200 });
      });
      const warnings = vi.fn();
      await exportSpansFailOpen([{
        ...sampleSpan,
        attributes: {
          password: 'hunter2hunter2',
          'http.request.header.authorization': 'Basic dXNlcjpwYXNz',
          apiKey: 12345,
          sessionToken: true,
          safe: 'hello',
        },
      }], {
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test' },
        fetchImpl,
        attributeAllowList,
        logger: warnings,
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(warnings).not.toHaveBeenCalled();
    },
  );

  it('redacts URL passwords in string attributes before export', async () => {
    const payloads: Array<{
      attributes: Array<{ key: string; value: Record<string, unknown> }>;
    }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const parsed = JSON.parse(init!.body as string);
      payloads.push(parsed.resourceSpans[0].scopeSpans[0].spans[0]);
      return new Response(null, { status: 200 });
    });

    await exportSpansFailOpen(
      [
        {
          ...sampleSpan,
          attributes: {
            dbUrl: 'postgres://appuser:super-secret-pass@db.example.test:5432/app',
            count: 2,
          },
        },
      ],
      {
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test' },
        fetchImpl,
      },
    );

    expect(payloads).toHaveLength(1);
    expect(payloads[0]!.attributes).toEqual([
      {
        key: 'dbUrl',
        value: { stringValue: 'postgres://appuser:[REDACTED]@db.example.test:5432/app' },
      },
      { key: 'count', value: { intValue: '2' } },
    ]);
  });

  it('filters attributes to attributeAllowList and still redacts allowed values', async () => {
    const payloads: Array<{
      attributes: Array<{ key: string; value: Record<string, unknown> }>;
    }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const parsed = JSON.parse(init!.body as string);
      payloads.push(parsed.resourceSpans[0].scopeSpans[0].spans[0]);
      return new Response(null, { status: 200 });
    });

    await exportSpansFailOpen(
      [
        {
          ...sampleSpan,
          attributes: {
            safeKey: 'hello',
            droppedSecret: 'should-not-leave',
            url: 'https://user:pass123@example.test/path',
          },
        },
      ],
      {
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test' },
        fetchImpl,
        attributeAllowList: ['safeKey', 'url'],
      },
    );

    expect(payloads).toHaveLength(1);
    expect(payloads[0]!.attributes).toEqual([
      { key: 'safeKey', value: { stringValue: 'hello' } },
      {
        key: 'url',
        value: { stringValue: 'https://user:[REDACTED]@example.test/path' },
      },
    ]);

    await exportSpansFailOpen([sampleSpan], {
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test' },
      fetchImpl,
      attributeAllowList: [],
    });

    expect(payloads).toHaveLength(2);
    expect(payloads[1]!.attributes).toEqual([]);
  });
});

describe('withTelemetrySpan', () => {
  it('records OK spans and propagates result', async () => {
    const payloads: Array<{ status: { code: number; message?: string }; name: string }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const parsed = JSON.parse(init!.body as string);
      payloads.push(parsed.resourceSpans[0].scopeSpans[0].spans[0]);
      return new Response(null, { status: 200 });
    });

    const result = await withTelemetrySpan(
      'op.ok',
      { step: 1 },
      async (ctx) => {
        expect(ctx.traceId).toMatch(/^[0-9a-f]{32}$/);
        expect(ctx.spanId).toMatch(/^[0-9a-f]{16}$/);
        return 42;
      },
      undefined,
      {
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test' },
        fetchImpl,
      },
    );

    expect(result).toBe(42);
    await vi.waitFor(() => expect(payloads).toHaveLength(1));
    expect(payloads[0]!.name).toBe('op.ok');
    expect(payloads[0]!.status).toEqual({ code: 1 });
  });

  it('records ERROR spans and rethrows errors', async () => {
    const payloads: Array<{ status: { code: number; message?: string }; parentSpanId?: string }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const parsed = JSON.parse(init!.body as string);
      payloads.push(parsed.resourceSpans[0].scopeSpans[0].spans[0]);
      return new Response(null, { status: 200 });
    });

    const parentTrace = newTraceId();
    const parentSpan = newSpanId();

    await expect(
      withTelemetrySpan(
        'op.fail',
        { step: 2 },
        async () => {
          throw new Error('downstream exploded');
        },
        { traceId: parentTrace, parentSpanId: parentSpan },
        {
          env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test' },
          fetchImpl,
        },
      ),
    ).rejects.toThrow('downstream exploded');

    await vi.waitFor(() => expect(payloads).toHaveLength(1));
    expect(payloads[0]!.parentSpanId).toBe(parentSpan);
    expect(payloads[0]!.status).toEqual({ code: 2, message: 'downstream exploded' });
  });

  it('redacts API keys in error status messages before export', async () => {
    const payloads: Array<{ status: { code: number; message?: string } }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const parsed = JSON.parse(init!.body as string);
      payloads.push(parsed.resourceSpans[0].scopeSpans[0].spans[0]);
      return new Response(null, { status: 200 });
    });

    const apiKey = 'sk-' + 'proj1234567890abcdef';

    await expect(
      withTelemetrySpan(
        'op.secretError',
        { step: 3 },
        async () => {
          throw new Error(`upstream failed with key ${apiKey}`);
        },
        undefined,
        {
          env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test' },
          fetchImpl,
        },
      ),
    ).rejects.toThrow(`upstream failed with key ${apiKey}`);

    await vi.waitFor(() => expect(payloads).toHaveLength(1));
    expect(payloads[0]!.status.code).toBe(2);
    expect(payloads[0]!.status.message).toBe('upstream failed with key [REDACTED]');
    expect(payloads[0]!.status.message).not.toContain(apiKey);
  });
});
