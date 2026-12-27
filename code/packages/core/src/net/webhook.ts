import { createHmac } from 'node:crypto';
import { createGuardedFetchWithConnectTimeout, type GuardedFetchOptions } from './guardedFetch.js';
import { assertPublicUrl, remainingTargetTimeout, resolveTarget, SafeFetchError } from './safeFetch.js';

export type WebhookSettings = Pick<GuardedFetchOptions, 'egress' | 'allowedHosts' | 'env' | 'allowedPorts'>;

export interface SendWebhookOptions extends WebhookSettings {
  url: string;
  body: string;
  secret: string;
  timeoutMs?: number;
  headerNames?: { signature?: string; timestamp?: string };
}

export async function isDeliverableUrl(url: string, settings: WebhookSettings = {}): Promise<boolean> {
  try {
    const target = assertPublicUrl(url, { allowedPorts: settings.allowedPorts });
    await resolveTarget(target, {
      egress: settings.egress,
      allowedHosts: settings.allowedHosts,
      env: settings.env,
    });
    return true;
  } catch (error) {
    if (error instanceof SafeFetchError && error.code !== 'dns_failed') return false;
    throw error;
  }
}

export async function sendWebhook(options: SendWebhookOptions): Promise<Response> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', options.secret).update(`${timestamp}.${options.body}`).digest('hex');
  const signatureName = options.headerNames?.signature ?? 'X-AF-Signature';
  const timestampName = options.headerNames?.timestamp ?? 'X-AF-Timestamp';
  if (signatureName.toLowerCase() === timestampName.toLowerCase()) {
    throw new TypeError('Webhook signature and timestamp headers must have different names');
  }
  const headers = new Headers({ 'Content-Type': 'application/json' });
  headers.set(signatureName, `sha256=${signature}`);
  headers.set(timestampName, timestamp);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  return createGuardedFetchWithConnectTimeout(
    options,
    (remaining) => remainingTargetTimeout(deadline, remaining),
  )(options.url, {
    method: 'POST',
    headers,
    body: options.body,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
}
