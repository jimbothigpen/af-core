import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from 'node:net';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import dns from 'node:dns/promises';
import http from 'node:http';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { CROSS_ORIGIN_ALLOWED_HEADERS, createGuardedFetch, sendWebhook } from '../../src/net/index.js';

afterEach(() => vi.restoreAllMocks());

function resolveLocalhost() {
  return vi.spyOn(dns, 'lookup').mockResolvedValue([
    { address: '::1', family: 6 },
    { address: '127.0.0.1', family: 4 },
  ] as never);
}

const servers: Server[] = [];
const tcpServers: TcpServer[] = [];
async function serve(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: new URL(`http://127.0.0.1:${port}`), fetch: createGuardedFetch({ egress: 'private', allowedPorts: [port] }) };
}
async function serveRaw(rawResponse: string) {
  let socketClosed!: () => void;
  const closed = new Promise<void>((resolve) => { socketClosed = resolve; });
  const server = createTcpServer((socket) => {
    socket.on('close', socketClosed);
    socket.once('data', () => {
      socket.write(rawResponse);
    });
  });
  tcpServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: new URL(`http://127.0.0.1:${port}`),
    fetch: createGuardedFetch({ egress: 'private', allowedPorts: [port] }),
    closed,
  };
}
afterAll(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  for (const server of tcpServers) {
    server.close();
  }
});

describe('createGuardedFetch', () => {
  it.each(['GET', 'POST'])('tries the second checked localhost address for %s', async (method) => {
    const { url, fetch } = await serve(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.end(`${req.method}:${Buffer.concat(chunks).toString()}`);
    });
    url.hostname = 'localhost';
    const lookup = resolveLocalhost();
    const response = await fetch(url, { method, body: method === 'POST' ? new Blob(['payload']) : undefined });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`${method}:${method === 'POST' ? 'payload' : ''}`);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it.each(['DELETE', 'OPTIONS', 'PUT', 'PATCH', 'POST'])('frames a %s request body', async (method) => {
    const { url, fetch } = await serve(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.end(Buffer.concat(chunks));
    });
    const response = await fetch(url, { method, body: 'payload' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('payload');
  });

  it('delivers a webhook body to the second checked localhost address', async () => {
    const { url } = await serve(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.end(Buffer.concat(chunks));
    });
    url.hostname = 'localhost';
    resolveLocalhost();
    const response = await sendWebhook({ url: url.href, body: '{"event":"test"}', secret: 'test', egress: 'private', allowedPorts: [url.port] });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"event":"test"}');
  });

  it('does not retry errors after a connection was established', async () => {
    const { url, fetch } = await serve((req) => req.socket.destroy());
    url.hostname = 'localhost';
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '127.0.0.1', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ] as never);
    const original = http.request;
    const request = vi.spyOn(http, 'request').mockImplementation(((...args: Parameters<typeof http.request>) => {
      const outgoing = original(...args);
      outgoing.once('socket', (socket) => socket.once('connect', () => {
        outgoing.destroy(Object.assign(new Error('failure after connect'), { code: 'ECONNREFUSED' }));
      }));
      return outgoing;
    }) as typeof http.request);
    await expect(fetch(url, { method: 'POST', body: 'once' })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('stops the address loop immediately on caller abort', async () => {
    const { url, fetch } = await serve((_req, res) => res.end('unexpected'));
    url.hostname = 'localhost';
    resolveLocalhost();
    const controller = new AbortController();
    const reason = new Error('caller stopped');
    const original = http.request;
    const request = vi.spyOn(http, 'request').mockImplementation(((...args: Parameters<typeof http.request>) => {
      const outgoing = original(...args);
      outgoing.once('error', () => controller.abort(reason));
      return outgoing;
    }) as typeof http.request);
    await expect(fetch(url, { signal: controller.signal })).rejects.toBe(reason);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(['timeout', 'abort'])('handles a silent first connection on %s', async (mode) => {
    const { url } = await serve((_req, res) => res.end('ok'));
    url.hostname = 'localhost';
    resolveLocalhost();
    const controller = new AbortController();
    const reason = new Error('stop connecting');
    let started!: () => void;
    const connecting = new Promise<void>((resolve) => { started = resolve; });
    const original = http.request;
    const request = vi.spyOn(http, 'request').mockImplementationOnce((() => {
      const outgoing = new EventEmitter() as http.ClientRequest;
      outgoing.end = (() => outgoing) as typeof outgoing.end;
      outgoing.destroy = ((error: Error) => {
        queueMicrotask(() => outgoing.emit('error', error));
        return outgoing;
      }) as typeof outgoing.destroy;
      started();
      return outgoing;
    }) as typeof http.request).mockImplementation(original);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fetch = createGuardedFetch({ egress: 'private', allowedPorts: [url.port], connectTimeoutMs: 50 });
      const pending = fetch(url, { signal: controller.signal });
      const outcome = pending.then((response) => response, (error: unknown) => error);
      await connecting;
      if (mode === 'abort') {
        controller.abort(reason);
        expect(await outcome).toBe(reason);
        expect(request).toHaveBeenCalledTimes(1);
      } else {
        await vi.advanceTimersByTimeAsync(50);
        vi.useRealTimers();
        const response = await pending;
        expect(response.status).toBe(200);
        expect(await response.text()).toBe('ok');
        expect(request).toHaveBeenCalledTimes(2);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('uploads multipart FormData with Blob, Request and Headers', async () => {
    const { url, fetch } = await serve(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ type: req.headers['content-type'], custom: req.headers['x-test'], body: Buffer.concat(chunks).toString() }));
    });
    const form = new FormData();
    form.append('title', 'example');
    form.append('file', new Blob(['file contents']), 'sample.txt');
    const request = new Request(url, { method: 'POST', headers: new Headers({ 'x-test': 'yes' }), body: form });
    const response = await fetch(request);
    const result = await response.json();
    expect(result.type).toContain('multipart/form-data; boundary=');
    expect(result.custom).toBe('yes');
    expect(result.body).toContain('name="title"');
    expect(result.body).toContain('filename="sample.txt"');
    expect(result.body).toContain('file contents');
    expect(response.url).toBe(url.href);
  });

  it('returns response chunks before the server finishes', async () => {
    let finish!: () => void;
    const { url, fetch } = await serve((_req, res) => {
      res.write('first');
      finish = () => res.end('second');
    });
    const response = await fetch(url);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
    finish();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('second');
    expect((await reader.read()).done).toBe(true);
  });

  it('checks redirected addresses even in private egress mode', async () => {
    const { url, fetch } = await serve((_req, res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/' });
      res.end();
    });
    const guarded = createGuardedFetch({ egress: 'private', allowedPorts: [Number(url.port), 80] });
    await expect(guarded(url)).rejects.toMatchObject({ code: 'blocked_address' });
    const manual = await fetch(url, { redirect: 'manual' });
    expect(manual.status).toBe(302);
    await manual.body?.cancel();
  });

  it('aborts a response while streaming and closes its connection', async () => {
    let closed!: () => void;
    const disconnected = new Promise<void>((resolve) => { closed = resolve; });
    const { url, fetch } = await serve((_req, res) => {
      res.on('close', closed);
      res.write('first');
    });
    const controller = new AbortController();
    const response = await fetch(url, { signal: controller.signal });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    const pending = reader.read();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await disconnected;
  });

  it('replays Blob uploads through 307 redirects and strips cross-origin secrets', async () => {
    const destination = await serve(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.end(JSON.stringify({ body: Buffer.concat(chunks).toString(), authorization: req.headers.authorization, key: req.headers['x-api-key'] }));
    });
    const source = await serve((_req, res) => {
      res.writeHead(307, { location: destination.url.href });
      res.end();
    });
    const fetch = createGuardedFetch({ egress: 'private', allowedPorts: [source.url.port, destination.url.port] });
    const response = await fetch(source.url, { method: 'POST', body: new Blob(['payload']), headers: { authorization: 'secret', 'x-api-key': 'secret' } });
    expect(await response.json()).toEqual({ body: 'payload' });
    expect(response.redirected).toBe(true);
    expect(response.url).toBe(destination.url.href);
  });

  it('honors redirect error mode and rejects loops', async () => {
    const { url, fetch } = await serve((_req, res) => {
      res.writeHead(302, { location: '/' });
      res.end();
    });
    await expect(fetch(url, { redirect: 'error' })).rejects.toThrow('Redirect forbidden');
    await expect(fetch(url)).rejects.toMatchObject({ code: 'redirect_loop' });
  });

  it('rejects pre-aborted requests', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(createGuardedFetch()('http://example.test', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('refuses private addresses when the given env blocks them', async () => {
    await expect(createGuardedFetch({ env: { OUTBOUND_ALLOW_PRIVATE: 'false' } })('http://127.0.0.1/')).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it('rejects invalid HTTP status codes with invalid_response and closes the connection', async () => {
    const { url, fetch, closed } = await serveRaw('HTTP/1.1 999 Invalid\r\nContent-Length: 0\r\n\r\n');
    await expect(fetch(url)).rejects.toMatchObject({ code: 'invalid_response' });
    await closed;
  });

  it('rejects control characters in statusText with invalid_response and closes the connection', async () => {
    const { url, fetch, closed } = await serveRaw('HTTP/1.1 200 Bad\x07Text\r\nContent-Length: 0\r\n\r\n');
    await expect(fetch(url)).rejects.toMatchObject({ code: 'invalid_response' });
    await closed;
  });

  it('rejects 101 Switching Protocols upgrade responses with invalid_response and closes the socket', async () => {
    const { url, fetch, closed } = await serveRaw('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    await expect(fetch(url)).rejects.toMatchObject({ code: 'invalid_response' });
    await closed;
  });

  it('allows up to 20 redirects and rejects the 21st with too_many_redirects', async () => {
    const { url, fetch } = await serve((req, res) => {
      const step = Number(req.url?.slice(1) ?? '0');
      if (step < 21) {
        res.writeHead(302, { location: `/${step + 1}` });
        res.end();
        return;
      }
      res.end('ok');
    });
    await expect(fetch(new URL('/1', url))).resolves.toMatchObject({ status: 200 });
    await expect(fetch(new URL('/0', url))).rejects.toMatchObject({ code: 'too_many_redirects' });
  });

  it('keeps only CROSS_ORIGIN_ALLOWED_HEADERS on cross-origin redirects', async () => {
    expect(CROSS_ORIGIN_ALLOWED_HEADERS).toEqual([
      'accept',
      'accept-language',
      'accept-encoding',
      'content-type',
      'content-language',
      'user-agent',
      'cache-control',
      'range',
      'if-none-match',
      'if-modified-since',
    ]);
    const destination = await serve((req, res) => {
      res.end(JSON.stringify({
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
        xApiKey: req.headers['x-api-key'],
        xGoogApiKey: req.headers['x-goog-api-key'],
        apiKey: req.headers['api-key'],
        proxyAuthorization: req.headers['proxy-authorization'],
        xTrace: req.headers['x-trace'],
        accept: req.headers.accept,
      }));
    });
    const source = await serve((_req, res) => {
      res.writeHead(302, { location: destination.url.href });
      res.end();
    });
    const fetch = createGuardedFetch({ egress: 'private', allowedPorts: [source.url.port, destination.url.port] });
    const response = await fetch(source.url, {
      headers: {
        authorization: 'Bearer secret',
        cookie: 'c=1',
        'x-api-key': 'k1',
        'x-goog-api-key': 'k2',
        'api-key': 'k3',
        'proxy-authorization': 'Basic p',
        'x-trace': 'keep',
        accept: 'application/json',
      },
    });
    expect(await response.json()).toEqual({ accept: 'application/json' });
  });

  it('drops x-my-service-key on cross-origin redirect while keeping accept, and keeps both on same-origin redirect', async () => {
    const destination = await serve((req, res) => {
      res.end(JSON.stringify({
        serviceKey: req.headers['x-my-service-key'],
        accept: req.headers.accept,
      }));
    });
    const source = await serve((_req, res) => {
      res.writeHead(302, { location: destination.url.href });
      res.end();
    });
    const fetch = createGuardedFetch({ egress: 'private', allowedPorts: [source.url.port, destination.url.port] });
    const crossOriginRes = await fetch(source.url, {
      headers: {
        'x-my-service-key': 'svc-secret',
        accept: 'application/json',
      },
    });
    expect(await crossOriginRes.json()).toEqual({ accept: 'application/json' });

    const sameOrigin = await serve((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/final' });
        res.end();
        return;
      }
      res.end(JSON.stringify({
        serviceKey: req.headers['x-my-service-key'],
        accept: req.headers.accept,
      }));
    });
    const sameOriginRes = await sameOrigin.fetch(new URL('/start', sameOrigin.url), {
      headers: {
        'x-my-service-key': 'svc-secret',
        accept: 'application/json',
      },
    });
    expect(await sameOriginRes.json()).toEqual({ serviceKey: 'svc-secret', accept: 'application/json' });
  });

  it('allows hosts in allowedHosts or OUTBOUND_ALLOWED_HOSTS and refuses hosts outside the list', async () => {
    const { url } = await serve((_req, res) => res.end('ok'));
    const port = Number(url.port);

    const allowedByOption = createGuardedFetch({ allowedPorts: [port], allowedHosts: ['127.0.0.1'] });
    expect(await (await allowedByOption(url)).text()).toBe('ok');

    const refusedByOption = createGuardedFetch({ allowedPorts: [port], allowedHosts: ['other.example.test'], env: { OUTBOUND_ALLOW_PRIVATE: 'false' } });
    await expect(refusedByOption(url)).rejects.toMatchObject({ code: 'blocked_address' });

    const allowedByEnv = createGuardedFetch({ allowedPorts: [port], env: { OUTBOUND_ALLOW_PRIVATE: 'false', OUTBOUND_ALLOWED_HOSTS: `127.0.0.1:${port}` } });
    expect(await (await allowedByEnv(url)).text()).toBe('ok');

    const refusedByEnv = createGuardedFetch({ allowedPorts: [port], env: { OUTBOUND_ALLOW_PRIVATE: 'false', OUTBOUND_ALLOWED_HOSTS: 'other.example.test' } });
    await expect(refusedByEnv(url)).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it('reads OUTBOUND_ALLOWED_HOSTS and OUTBOUND_ALLOW_PRIVATE from process.env and lets explicit egress win', async () => {
    const { url } = await serve((_req, res) => res.end('ok'));
    const port = Number(url.port);
    const prevAllowed = process.env.OUTBOUND_ALLOWED_HOSTS;
    const prevPrivate = process.env.OUTBOUND_ALLOW_PRIVATE;
    try {
      delete process.env.OUTBOUND_ALLOWED_HOSTS;
      process.env.OUTBOUND_ALLOW_PRIVATE = 'false';
      await expect(createGuardedFetch({ allowedPorts: [port] })(url)).rejects.toMatchObject({ code: 'blocked_address' });

      process.env.OUTBOUND_ALLOWED_HOSTS = '127.0.0.1';
      expect(await (await createGuardedFetch({ allowedPorts: [port] })(url)).text()).toBe('ok');

      delete process.env.OUTBOUND_ALLOWED_HOSTS;
      process.env.OUTBOUND_ALLOW_PRIVATE = 'true';
      expect(await (await createGuardedFetch({ allowedPorts: [port] })(url)).text()).toBe('ok');

      await expect(createGuardedFetch({ allowedPorts: [port], egress: 'public' })(url)).rejects.toMatchObject({ code: 'blocked_address' });
    } finally {
      if (prevAllowed === undefined) delete process.env.OUTBOUND_ALLOWED_HOSTS;
      else process.env.OUTBOUND_ALLOWED_HOSTS = prevAllowed;
      if (prevPrivate === undefined) delete process.env.OUTBOUND_ALLOW_PRIVATE;
      else process.env.OUTBOUND_ALLOW_PRIVATE = prevPrivate;
    }
  });
});

describe('createGuardedFetch resolve hook and allowLoopback: false (streamed)', () => {
  it('uses the resolve hook and connects to the checked address for streamed requests', async () => {
    const { url } = await serve(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.end(`${req.method}:${Buffer.concat(chunks).toString()}`);
    });
    const resolve = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }]);
    const fetch = createGuardedFetch({
      egress: 'private',
      allowedPorts: [url.port],
      resolve,
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('streamed-body'));
        controller.close();
      },
    });
    const response = await fetch(`http://service.example.test:${url.port}/upload`, {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('POST:streamed-body');
    expect(resolve).toHaveBeenCalledWith('service.example.test');
  });

  it.each([
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
  ])('refuses %s in createGuardedFetch when egress is private and allowLoopback is false', async (targetUrl) => {
    const fetch = createGuardedFetch({ egress: 'private', allowLoopback: false });
    await expect(fetch(targetUrl)).rejects.toMatchObject({ code: 'blocked_address' });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('payload'));
        controller.close();
      },
    });
    await expect(
      fetch(targetUrl, { method: 'POST', body: stream, duplex: 'half' } as RequestInit),
    ).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it('refuses a name that resolves first to a private address and then loopback without connecting', async () => {
    const requestSpy = vi.spyOn(http, 'request');
    const fetch = createGuardedFetch({
      egress: 'private',
      allowLoopback: false,
      resolve: async () => [
        { address: '192.168.1.10', family: 4 }, // af-verify-scrub-ignore: deliberate SSRF security fixture
        { address: '127.0.0.1', family: 4 },
      ],
    });
    await expect(fetch('http://mixed.example.test/')).rejects.toMatchObject({ code: 'blocked_address' });
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('refuses a redirect to loopback in createGuardedFetch when allowLoopback is false', async () => {
    const requestSpy = vi.spyOn(http, 'request').mockImplementationOnce((() => {
      const outgoing = new EventEmitter() as http.ClientRequest;
      outgoing.end = (() => {
        queueMicrotask(() => {
          const stream = new PassThrough();
          const res = stream as unknown as http.IncomingMessage;
          res.statusCode = 302;
          res.statusMessage = 'Found';
          res.rawHeaders = ['Location', 'http://127.0.0.1/admin'];
          res.headers = { location: 'http://127.0.0.1/admin' };
          outgoing.emit('response', res);
          stream.end();
        });
        return outgoing;
      }) as typeof outgoing.end;
      outgoing.destroy = (() => outgoing) as typeof outgoing.destroy;
      return outgoing;
    }) as typeof http.request);

    const fetch = createGuardedFetch({
      egress: 'private',
      allowLoopback: false,
      resolve: async (host) =>
        host === 'private.example.test'
          ? [{ address: '10.0.0.5', family: 4 }] // af-verify-scrub-ignore: deliberate SSRF security fixture
          : [{ address: host, family: 4 }],
    });
    await expect(fetch('http://private.example.test/start')).rejects.toMatchObject({ code: 'blocked_address' });
    expect(requestSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps default egress: private allowing loopback when allowLoopback is omitted', async () => {
    const { url, fetch } = await serve((_req, res) => res.end('ok'));
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
  });
});
