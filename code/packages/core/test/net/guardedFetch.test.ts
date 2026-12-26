import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { createGuardedFetch } from '../../src/net/index.js';

const servers: Server[] = [];
async function serve(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: new URL(`http://127.0.0.1:${port}`), fetch: createGuardedFetch({ egress: 'private', allowedPorts: [port] }) };
}
afterAll(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

describe('createGuardedFetch', () => {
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

  it('defaults to public egress regardless of ambient private settings', async () => {
    await expect(createGuardedFetch()('http://127.0.0.1/')).rejects.toMatchObject({ code: 'blocked_address' });
  });
});
