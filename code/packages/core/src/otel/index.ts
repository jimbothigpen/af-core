import crypto from 'node:crypto';
import { getEnvBool, getEnvOrFile } from '../config/env.js';
import { isSensitiveKey, REDACTED, redactText } from '../ops/logger.js';

export type TelemetryConfig = {
  enabled: boolean;
  endpoint: string;
  headers: Record<string, string>;
  serviceName: string;
};

export type SpanRecord = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Record<string, string | number | boolean>;
  statusCode: 1 | 2; // 1 = OK, 2 = ERROR
  statusMessage?: string;
};

export interface TelemetryLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface ExportSpansOptions {
  env?: NodeJS.ProcessEnv;
  config?: TelemetryConfig;
  defaultServiceName?: string;
  scopeName?: string;
  scopeVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  logger?: TelemetryLogger | ((message: string) => void);
  /** Optional allow list of span attribute keys to export; when omitted, all keys are exported (with values redacted). */
  attributeAllowList?: Iterable<string>;
}

function parseHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || !raw.trim()) return out;
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string') out[k] = v;
        }
        return out;
      }
    } catch {
      // fall through to key=value parsing
    }
  }
  for (const part of trimmed.split(',')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k && v) out[k] = v;
    }
  }
  return out;
}

export function getTelemetryConfig(
  env: NodeJS.ProcessEnv = process.env,
  defaultServiceName = 'af-service',
): TelemetryConfig {
  const endpoint = (getEnvOrFile('OTEL_EXPORTER_OTLP_ENDPOINT', env) ?? '')
    .trim()
    .replace(/\/+$/, '');
  const enabled = getEnvBool('OTEL_ENABLED', Boolean(endpoint), env) && Boolean(endpoint);
  const rawHeaders = getEnvOrFile('OTEL_EXPORTER_OTLP_HEADERS', env);
  const serviceName = (
    getEnvOrFile('OTEL_SERVICE_NAME', env) ||
    defaultServiceName ||
    'af-service'
  ).trim();

  return {
    enabled,
    endpoint,
    headers: parseHeaders(rawHeaders),
    serviceName,
  };
}

function toOtlpAttributes(
  attrs: Record<string, string | number | boolean>,
  allowList?: ReadonlySet<string>,
): Array<{ key: string; value: Record<string, unknown> }> {
  return Object.entries(attrs)
    .filter(([key]) => allowList === undefined || allowList.has(key))
    .map(([key, val]) => {
      if (isSensitiveKey(key)) {
        return { key, value: { stringValue: REDACTED } };
      }
      if (typeof val === 'boolean') {
        return { key, value: { boolValue: val } };
      }
      if (typeof val === 'number') {
        if (!Number.isFinite(val)) {
          return { key, value: { stringValue: String(val) } };
        }
        return Number.isInteger(val)
          ? { key, value: { intValue: String(val) } }
          : { key, value: { doubleValue: val } };
      }
      return { key, value: { stringValue: redactText(String(val)).slice(0, 512) } };
    });
}

function sanitizeTelemetryError(err: unknown, headers: Record<string, string>): string {
  let msg = redactText(err instanceof Error ? err.message : String(err));
  for (const secret of Object.values(headers)) {
    if (secret && secret.length >= 4) {
      msg = msg.split(secret).join(REDACTED);
    }
  }
  return msg;
}

function logWarning(
  logger: ExportSpansOptions['logger'],
  message: string,
): void {
  if (typeof logger === 'function') {
    logger(message);
    return;
  }
  if (logger && typeof logger.warn === 'function') {
    logger.warn(message);
    return;
  }
  console.warn(message);
}

/**
 * Fail-open non-blocking OTLP/HTTP JSON span export (compatible with Langfuse
 * `/api/public/otel/v1/traces` and any standard OTLP HTTP collector).
 */
export async function exportSpansFailOpen(
  spans: SpanRecord[],
  options: ExportSpansOptions = {},
): Promise<void> {
  if (spans.length === 0) return;
  const cfg =
    options.config ?? getTelemetryConfig(options.env, options.defaultServiceName);
  if (!cfg.enabled || !cfg.endpoint) return;

  const allowList =
    options.attributeAllowList !== undefined
      ? new Set(options.attributeAllowList)
      : undefined;

  const url = cfg.endpoint.endsWith('/v1/traces')
    ? cfg.endpoint
    : `${cfg.endpoint}/v1/traces`;

  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            {
              key: 'service.name',
              value: { stringValue: cfg.serviceName },
            },
          ],
        },
        scopeSpans: [
          {
            scope: {
              name: options.scopeName ?? cfg.serviceName,
              version: options.scopeVersion ?? '1.0.0',
            },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: 1,
              startTimeUnixNano: s.startTimeUnixNano,
              endTimeUnixNano: s.endTimeUnixNano,
              attributes: toOtlpAttributes(s.attributes, allowList),
              status: {
                code: s.statusCode,
                ...(s.statusMessage ? { message: redactText(s.statusMessage) } : {}),
              },
            })),
          },
        ],
      },
    ],
  };

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1, options.timeoutMs ?? 3000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        ...cfg.headers,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      logWarning(
        options.logger,
        `OTLP telemetry export fail-open: HTTP ${res.status}`,
      );
    }
  } catch (err) {
    logWarning(
      options.logger,
      `OTLP telemetry export fail-open: ${sanitizeTelemetryError(err, cfg.headers)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

export function newTraceId(): string {
  return crypto.randomBytes(16).toString('hex');
}

export function newSpanId(): string {
  return crypto.randomBytes(8).toString('hex');
}

export async function withTelemetrySpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: (spanCtx: { traceId: string; spanId: string }) => Promise<T>,
  parent?: { traceId: string; parentSpanId?: string },
  options?: ExportSpansOptions,
): Promise<T> {
  const traceId = parent?.traceId || newTraceId();
  const spanId = newSpanId();
  const startNs = (BigInt(Date.now()) * BigInt(1_000_000)).toString();

  try {
    const result = await fn({ traceId, spanId });
    const endNs = (BigInt(Date.now()) * BigInt(1_000_000)).toString();
    void exportSpansFailOpen(
      [
        {
          traceId,
          spanId,
          parentSpanId: parent?.parentSpanId,
          name,
          startTimeUnixNano: startNs,
          endTimeUnixNano: endNs,
          attributes,
          statusCode: 1,
        },
      ],
      options,
    );
    return result;
  } catch (err: unknown) {
    const endNs = (BigInt(Date.now()) * BigInt(1_000_000)).toString();
    const statusMessage = redactText(err instanceof Error ? err.message : String(err));
    void exportSpansFailOpen(
      [
        {
          traceId,
          spanId,
          parentSpanId: parent?.parentSpanId,
          name,
          startTimeUnixNano: startNs,
          endTimeUnixNano: endNs,
          attributes,
          statusCode: 2,
          statusMessage,
        },
      ],
      options,
    );
    throw err;
  }
}
