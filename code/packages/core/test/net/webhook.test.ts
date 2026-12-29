import { createHmac } from 'node:crypto';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import http, { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { isDeliverableUrl, SafeFetchError, sendWebhook } from '../../src/net/index.js';

const servers: Server[] = [];
async function serve(handler: Parameters<typeof createServer>[1]) {
const server = createServer(handler);
servers.push(server);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address() as AddressInfo;
return { url: `http://127.0.0.1:${port}/hook`, allowedPorts: [port], egress: 'private' as const };
}
afterAll(() => {
for (const server of servers) {
server.closeAllConnections();
server.close();
}
});

describe('sendWebhook', () => {
it('POSTs exact UTF-8 bytes and a recomputable timestamp-bound signature', async () => {
const target = await serve(async (req, res) => {
const chunks = [];
for await (const chunk of req) chunks.push(chunk);
res.end(JSON.stringify({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() }));
});
const body = '{"message":"héllo 🌍"}';
const before = Math.floor(Date.now() / 1000);
const response = await sendWebhook({ ...target, body, secret: 'test-secret' });
expect(response.status).toBe(200);
const received = await response.json();
expect(received.method).toBe('POST');
expect(received.body).toBe(body);
expect(received.headers['content-type']).toBe('application/json');
const timestamp = received.headers['x-af-timestamp'];
expect(Number(timestamp)).toBeGreaterThanOrEqual(before);
expect(Number(timestamp)).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
expect(received.headers['x-af-signature']).toBe(`sha256=${createHmac('sha256', 'test-secret').update(`${timestamp}.${body}`).digest('hex')}`);
expect(JSON.stringify(received)).not.toContain('test-secret');
});

it('supports legacy header names without also sending default names', async () => {
const target = await serve((req, res) => res.end(JSON.stringify(req.headers)));
const response = await sendWebhook({ ...target, body: '{}', secret: 'legacy-secret', headerNames: { signature: 'X-Task-Signature', timestamp: 'X-Task-Timestamp' } });
const headers = await response.json();
expect(headers['x-task-signature']).toBe(`sha256=${createHmac('sha256', 'legacy-secret').update(`${headers['x-task-timestamp']}.{}`).digest('hex')}`);
expect(headers['x-af-signature']).toBeUndefined();
expect(headers['x-af-timestamp']).toBeUndefined();
});

it('refuses redirects rather than forwarding signatures to another target', async () => {
let called = false;
const destination = await serve((_req, res) => { called = true; res.end(); });
const source = await serve((_req, res) => { res.writeHead(307, { location: destination.url }); res.end(); });
await expect(sendWebhook({ ...source, allowedPorts: [...source.allowedPorts, ...destination.allowedPorts], body: '{}', secret: 'secret' })).rejects.toThrow('Redirect forbidden');
expect(called).toBe(false);
});

it.each([
  { timeoutMs: undefined, expectedTimeoutMs: 10_000 },
  { timeoutMs: 20_000, expectedTimeoutMs: 20_000 },
])('aborts a hung receiver with timeoutMs=$timeoutMs using $expectedTimeoutMs ms', async ({ timeoutMs, expectedTimeoutMs }) => {
  const hanging = await serve(() => {});
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => nativeTimeout(30));
  try {
    const delivery = sendWebhook({ ...hanging, body: '{}', secret: 'secret', timeoutMs });
    void delivery.catch(() => {});
    expect(timeout).toHaveBeenCalledExactlyOnceWith(expectedTimeoutMs);
    await expect(delivery).rejects.toMatchObject({ name: 'TimeoutError' });
  } finally {
    timeout.mockRestore();
  }
});

it('honors an explicit timeout and preserves non-success HTTP responses', async () => {
const hanging = await serve(() => {});
await expect(sendWebhook({ ...hanging, body: '{}', secret: 'secret', timeoutMs: 30 })).rejects.toMatchObject({ name: 'TimeoutError' });
const failed = await serve((_req, res) => { res.writeHead(503); res.end('retry later'); });
const response = await sendWebhook({ ...failed, body: '{}', secret: 'secret' });
expect(response.status).toBe(503);
expect(await response.text()).toBe('retry later');
});

it('delivers to the second address in under timeoutMs when the first address stays silent', async () => {
const received: string[] = [];
const target = await serve(async (req, res) => {
const chunks = [];
for await (const chunk of req) chunks.push(chunk);
received.push(Buffer.concat(chunks).toString());
res.end('ok');
});
const port = target.allowedPorts[0]!;
const url = `http://hooks.example.test:${port}/hook`;
const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([
{ address: '127.0.0.2', family: 4 },
{ address: '127.0.0.1', family: 4 },
] as never);
const originalRequest = http.request;
const request = vi.spyOn(http, 'request').mockImplementationOnce((() => {
const outgoing = new EventEmitter() as http.ClientRequest;
outgoing.end = (() => outgoing) as typeof outgoing.end;
outgoing.destroy = ((error?: Error) => {
queueMicrotask(() => outgoing.emit('error', error ?? new Error('destroyed')));
return outgoing;
}) as typeof outgoing.destroy;
return outgoing;
}) as typeof http.request).mockImplementation(originalRequest);
try {
const startedAt = Date.now();
const response = await sendWebhook({
url,
allowedPorts: [port],
egress: 'private',
body: '{"ok":true}',
secret: 'secret',
timeoutMs: 2000,
});
const elapsedMs = Date.now() - startedAt;
expect(response.status).toBe(200);
expect(await response.text()).toBe('ok');
expect(received).toEqual(['{"ok":true}']);
expect(elapsedMs).toBeLessThan(2000);
expect(request).toHaveBeenCalledTimes(2);
} finally {
request.mockRestore();
lookup.mockRestore();
}
});

it('never exceeds timeoutMs when all addresses stay silent', async () => {
const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([
{ address: '127.0.0.2', family: 4 },
{ address: '127.0.0.1', family: 4 },
] as never);
const request = vi.spyOn(http, 'request').mockImplementation((() => {
const outgoing = new EventEmitter() as http.ClientRequest;
outgoing.end = (() => outgoing) as typeof outgoing.end;
outgoing.destroy = ((error?: Error) => {
queueMicrotask(() => outgoing.emit('error', error ?? new Error('destroyed')));
return outgoing;
}) as typeof outgoing.destroy;
return outgoing;
}) as typeof http.request);
try {
const startedAt = Date.now();
await expect(sendWebhook({
url: 'http://hooks.example.test:8080/hook',
allowedPorts: [8080],
egress: 'private',
body: '{}',
secret: 'secret',
timeoutMs: 200,
})).rejects.toMatchObject({ name: 'TimeoutError' });
const elapsedMs = Date.now() - startedAt;
expect(elapsedMs).toBeLessThan(1000);
expect(request).toHaveBeenCalledTimes(2);
} finally {
request.mockRestore();
lookup.mockRestore();
}
});
});

describe('isDeliverableUrl', () => {
it('refuses a port at save time using the same settings as delivery', async () => {
const target = await serve((_req, res) => res.end());
expect(await isDeliverableUrl(target.url, { egress: 'private' })).toBe(false);
await expect(sendWebhook({ url: target.url, egress: 'private', body: '{}', secret: 'secret' })).rejects.toMatchObject({ code: 'invalid_port' });
expect(await isDeliverableUrl(target.url, target)).toBe(true);
expect((await sendWebhook({ ...target, body: '{}', secret: 'secret' })).status).toBe(200);
});

it('rejects invalid URLs, credentials, blocked private addresses, and metadata in every mode', async () => {
for (const url of ['not a URL', 'file:///etc/passwd', 'https://user:pass@example.test', 'http://127.0.0.1/']) {
expect(await isDeliverableUrl(url, { env: { OUTBOUND_ALLOW_PRIVATE: 'false' } })).toBe(false);
}
for (const egress of ['public', 'private', 'any'] as const) {
expect(await isDeliverableUrl('http://169.254.169.254/', { egress })).toBe(false);
}
expect(await isDeliverableUrl('http://127.0.0.1/', { egress: 'private' })).toBe(true);
});

it('honors allowedHosts, OUTBOUND_ALLOWED_HOSTS, OUTBOUND_ALLOW_PRIVATE, and explicit egress for both isDeliverableUrl and sendWebhook', async () => {
const target = await serve((_req, res) => res.end('ok'));
const port = target.allowedPorts[0]!;

expect(await isDeliverableUrl(target.url, { allowedPorts: [port], allowedHosts: ['127.0.0.1'] })).toBe(true);
expect((await sendWebhook({ url: target.url, allowedPorts: [port], allowedHosts: ['127.0.0.1'], body: '{}', secret: 'secret' })).status).toBe(200);

expect(await isDeliverableUrl(target.url, { allowedPorts: [port], allowedHosts: ['other.example.test'], env: { OUTBOUND_ALLOW_PRIVATE: 'false' } })).toBe(false);
await expect(sendWebhook({ url: target.url, allowedPorts: [port], allowedHosts: ['other.example.test'], env: { OUTBOUND_ALLOW_PRIVATE: 'false' }, body: '{}', secret: 'secret' })).rejects.toMatchObject({ code: 'blocked_address' });

expect(await isDeliverableUrl(target.url, { allowedPorts: [port], env: { OUTBOUND_ALLOW_PRIVATE: 'false', OUTBOUND_ALLOWED_HOSTS: `127.0.0.1:${port}` } })).toBe(true);
expect((await sendWebhook({ url: target.url, allowedPorts: [port], env: { OUTBOUND_ALLOW_PRIVATE: 'false', OUTBOUND_ALLOWED_HOSTS: `127.0.0.1:${port}` }, body: '{}', secret: 'secret' })).status).toBe(200);

expect(await isDeliverableUrl(target.url, { allowedPorts: [port], env: { OUTBOUND_ALLOW_PRIVATE: 'true' } })).toBe(true);
expect((await sendWebhook({ url: target.url, allowedPorts: [port], env: { OUTBOUND_ALLOW_PRIVATE: 'true' }, body: '{}', secret: 'secret' })).status).toBe(200);

expect(await isDeliverableUrl(target.url, { allowedPorts: [port], egress: 'public', env: { OUTBOUND_ALLOW_PRIVATE: 'true' } })).toBe(false);
await expect(sendWebhook({ url: target.url, allowedPorts: [port], egress: 'public', env: { OUTBOUND_ALLOW_PRIVATE: 'true' }, body: '{}', secret: 'secret' })).rejects.toMatchObject({ code: 'blocked_address' });

const prevAllowed = process.env.OUTBOUND_ALLOWED_HOSTS;
const prevPrivate = process.env.OUTBOUND_ALLOW_PRIVATE;
try {
  delete process.env.OUTBOUND_ALLOWED_HOSTS;
  process.env.OUTBOUND_ALLOW_PRIVATE = 'false';
  expect(await isDeliverableUrl(target.url, { allowedPorts: [port] })).toBe(false);
  await expect(sendWebhook({ url: target.url, allowedPorts: [port], body: '{}', secret: 'secret' })).rejects.toMatchObject({ code: 'blocked_address' });

  process.env.OUTBOUND_ALLOWED_HOSTS = '127.0.0.1';
  expect(await isDeliverableUrl(target.url, { allowedPorts: [port] })).toBe(true);
  expect((await sendWebhook({ url: target.url, allowedPorts: [port], body: '{}', secret: 'secret' })).status).toBe(200);

  delete process.env.OUTBOUND_ALLOWED_HOSTS;
  process.env.OUTBOUND_ALLOW_PRIVATE = 'true';
  expect(await isDeliverableUrl(target.url, { allowedPorts: [port] })).toBe(true);
  expect((await sendWebhook({ url: target.url, allowedPorts: [port], body: '{}', secret: 'secret' })).status).toBe(200);
} finally {
  if (prevAllowed === undefined) delete process.env.OUTBOUND_ALLOWED_HOSTS;
  else process.env.OUTBOUND_ALLOWED_HOSTS = prevAllowed;
  if (prevPrivate === undefined) delete process.env.OUTBOUND_ALLOW_PRIVATE;
  else process.env.OUTBOUND_ALLOW_PRIVATE = prevPrivate;
}
});

it('throws SafeFetchError with code dns_failed when name lookup fails', async () => {
  const lookup = vi.spyOn(dns, 'lookup').mockRejectedValue(Object.assign(new Error('dns down'), { code: 'EAI_AGAIN' }));
  try {
    await expect(isDeliverableUrl('https://hooks.example.test/webhook')).rejects.toSatisfy(
      (err: unknown) => err instanceof SafeFetchError && err.code === 'dns_failed',
    );
  } finally {
    lookup.mockRestore();
  }
});

it('returns false when name lookup resolves to a private address', async () => {
  const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '10.0.0.1', family: 4 }] as never); // af-verify-scrub-ignore: synthetic RFC1918 test fixture
  try {
    expect(await isDeliverableUrl('https://hooks.example.test/webhook', { env: { OUTBOUND_ALLOW_PRIVATE: 'false' } })).toBe(false);
  } finally {
    lookup.mockRestore();
  }
});

it('returns true when name lookup resolves to a public address', async () => {
  const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
  try {
    expect(await isDeliverableUrl('https://hooks.example.test/webhook')).toBe(true);
  } finally {
    lookup.mockRestore();
  }
});
});
