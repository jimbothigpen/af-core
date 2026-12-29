import { createServer, type Server } from 'node:http';
import http from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { blockedAddressRanges, metadataHosts, parseIpLiteral } from '../../src/net/index.js';
import {
  SafeFetchError,
  assertPublicUrl,
  assertRedirectAllowed,
  createPinnedLookup,
  isBlockedAddress,
  resolveTarget,
  safeFetch,
} from '../../src/net/safeFetch.js';

const servers: Server[] = [];

function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

function listenPort(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve(port);
    });
  });
}

afterAll(() => {
  for (const server of servers) server.close();
});

describe('egress policy', () => {
  it.each(['private', 'any'] as const)('always refuses metadata and link-local in %s', async (egress) => {
    for (const address of ['169.254.169.254', '169.254.1.2', 'fe80::1', 'fd00:ec2::254', '100.100.100.200', '::ffff:169.254.169.254', '64:ff9b::169.254.169.254', '2002:a9fe:a9fe::1']) { // af-verify-scrub-ignore: deliberate SSRF security test fixture
      await expect(resolveTarget(new URL('http://internal.test'), {
        env: {}, egress, allowedHosts: ['internal.test'],
        resolve: async () => [{ address, family: address.includes(':') ? 6 : 4 }],
      })).rejects.toMatchObject({ code: 'blocked_address' });
    }
    await expect(resolveTarget(new URL('http://metadata.google.internal./'), { // af-verify-scrub-ignore: deliberate SSRF security test fixture
      env: {}, egress, resolve: async () => [{ address: '1.1.1.1', family: 4 }],
    })).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it.each([
    { egress: 'private' as const },
    { allowPrivate: true },
    { env: { OUTBOUND_ALLOW_PRIVATE: 'true' } },
  ])('allows LAN addresses with %j', async (policy) => {
    await expect(resolveTarget(new URL('http://lan.test'), {
      env: {}, ...policy, resolve: async () => [{ address: '192.168.1.2', family: 4 }], // af-verify-scrub-ignore: deliberate SSRF security test fixture
    })).resolves.toMatchObject({ address: '192.168.1.2' }); // af-verify-scrub-ignore: deliberate SSRF security test fixture
  });

  it('warns once for the legacy alias and maps it to private', async () => {
    vi.resetModules();
    const { resolveTarget: resolve } = await import('../../src/net/safeFetch.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const options = { env: { SCRAPER_ALLOW_INTERNAL_URLS: 'true' }, resolve: async () => [{ address: '169.254.169.254', family: 4 }] };
      for (let i = 0; i < 2; i += 1) {
        await expect(resolve(new URL('http://internal.test'), options)).rejects.toMatchObject({ code: 'blocked_address' });
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('OUTBOUND_ALLOW_PRIVATE'));
    } finally {
      warn.mockRestore();
    }
  });

  it('honors explicit public mode over environment and rejects invalid addresses even in any', async () => {
    await expect(resolveTarget(new URL('http://lan.test'), {
      egress: 'public', env: { OUTBOUND_ALLOW_PRIVATE: 'true' },
      resolve: async () => [{ address: '192.168.1.2', family: 4 }], // af-verify-scrub-ignore: deliberate SSRF security test fixture
    })).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(resolveTarget(new URL('http://lan.test'), {
      egress: 'any', env: {}, resolve: async () => [{ address: 'invalid', family: 4 }],
    })).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it('uses the supplied port list instead of adding standard ports', () => {
    expect(() => assertPublicUrl('https://example.test', { allowedPorts: [8080] })).toThrow(/not allowed/);
    expect(() => assertPublicUrl('http://example.test', { allowedPorts: [] })).toThrow(/not allowed/);
    expect(assertPublicUrl('http://example.test:8080', { allowedPorts: [8080] }).port).toBe('8080');
  });

  it('exports ranges, metadata names, and parsed IP bytes', () => {
    expect(blockedAddressRanges).toContain('169.254.0.0/16');
    expect(metadataHosts).toContain('metadata.google.internal'); // af-verify-scrub-ignore: deliberate SSRF security test fixture
    expect(parseIpLiteral('192.168.1.2')).toEqual({ family: 4, bytes: new Uint8Array([192, 168, 1, 2]), canonical: '192.168.1.2' }); // af-verify-scrub-ignore: deliberate SSRF security test fixture
    expect(parseIpLiteral('2001:0DB8:0:0:0:0:0:1')).toMatchObject({ family: 6, canonical: '2001:db8::1' });
    expect(parseIpLiteral('::ffff:192.0.2.1')?.bytes).toHaveLength(16);
    for (const text of ['no-ip', '999.1.1.1', '1::2::3', '1:2:3:4:5:6:7:8::', 'fe80::1%eth0']) expect(parseIpLiteral(text)).toBeNull();
  });

  it('lists IPv4-mapped and Teredo ranges in blockedAddressRanges without blocking ::ffff:8.8.8.8', () => {
    expect(blockedAddressRanges).toContain('::ffff:0:0/96');
    expect(blockedAddressRanges).toContain('2001::/32');
    expect(isBlockedAddress('::ffff:8.8.8.8')).toBe(false);
  });
});

describe('resolveTarget (X10)', () => {
  it('rejects a hostname that resolves to a private address', async () => {
    await expect(
      resolveTarget(new URL('https://rebind.example.test/'), {
        env: { OUTBOUND_ALLOW_PRIVATE: 'false' },
        resolve: async () => [{ address: '10.0.0.5', family: 4 }], // af-verify-scrub-ignore: deliberate SSRF security fixture
      }),
    ).rejects.toThrow(/private or reserved/);
  });

  it('rejects when ANY resolved record is private', async () => {
    await expect(
      resolveTarget(new URL('https://multi.example.test/'), {
        env: { OUTBOUND_ALLOW_PRIVATE: 'false' },
        resolve: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      }),
    ).rejects.toThrow(/private or reserved/);
  });

  it('pins the validated address', async () => {
    const target = await resolveTarget(new URL('https://example.test/'), {
      env: {},
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    expect(target.address).toBe('93.184.216.34');
    expect(target.family).toBe(4);
  });

  it('honours the host allow-list for internal integrations', async () => {
    const target = await resolveTarget(new URL('http://internal.example.test/'), {
      env: {},
      allowedHosts: ['internal.example.test'],
      resolve: async () => [{ address: '10.0.0.5', family: 4 }], // af-verify-scrub-ignore: deliberate SSRF security fixture
    });
    expect(target.address).toBe('10.0.0.5'); // af-verify-scrub-ignore: deliberate SSRF security fixture
  });

  it('honours SCRAPER_ALLOW_INTERNAL_URLS', async () => {
    const target = await resolveTarget(new URL('http://internal.example.test/'), {
      env: { SCRAPER_ALLOW_INTERNAL_URLS: 'true' },
      resolve: async () => [{ address: '10.0.0.5', family: 4 }], // af-verify-scrub-ignore: deliberate SSRF security fixture
    });
    expect(target.address).toBe('10.0.0.5'); // af-verify-scrub-ignore: deliberate SSRF security fixture
  });

  it('fails closed on DNS errors', async () => {
    await expect(
      resolveTarget(new URL('https://nx.example.test/'), {
        env: {},
        resolve: async () => {
          throw new Error('ENOTFOUND');
        },
      }),
    ).rejects.toThrow(/Could not resolve/);
  });
});

describe('allowedHosts and OUTBOUND_ALLOWED_HOSTS (core-332)', () => {
  it('matches *.domain for one or more labels, never for the domain itself', async () => {
    const opts = {
      env: { OUTBOUND_ALLOW_PRIVATE: 'false' },
      allowedHosts: ['*.example.test'],
      resolve: async () => [{ address: '10.0.0.5', family: 4 }], // af-verify-scrub-ignore: deliberate SSRF security fixture
    };
    await expect(resolveTarget(new URL('http://api.example.test/'), opts)).resolves.toMatchObject({ address: '10.0.0.5' }); // af-verify-scrub-ignore: deliberate SSRF security fixture
    await expect(resolveTarget(new URL('http://v1.api.example.test/'), opts)).resolves.toMatchObject({ address: '10.0.0.5' }); // af-verify-scrub-ignore: deliberate SSRF security fixture
    await expect(resolveTarget(new URL('http://example.test/'), opts)).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(resolveTarget(new URL('http://notexample.test/'), opts)).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it('matches host:port only on the specified port', async () => {
    const opts = {
      env: { OUTBOUND_ALLOW_PRIVATE: 'false' },
      allowedHosts: ['svc.example.test:8080', 'tls.example.test:443'],
      resolve: async () => [{ address: '192.168.1.10', family: 4 }], // af-verify-scrub-ignore: deliberate SSRF security fixture
    };
    await expect(resolveTarget(new URL('http://svc.example.test:8080/'), opts)).resolves.toMatchObject({ address: '192.168.1.10' }); // af-verify-scrub-ignore: deliberate SSRF security fixture
    await expect(resolveTarget(new URL('https://tls.example.test/'), opts)).resolves.toMatchObject({ address: '192.168.1.10' }); // af-verify-scrub-ignore: deliberate SSRF security fixture
    await expect(resolveTarget(new URL('http://svc.example.test/'), opts)).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(resolveTarget(new URL('http://svc.example.test:9090/'), opts)).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(resolveTarget(new URL('http://tls.example.test/'), opts)).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it('reads OUTBOUND_ALLOWED_HOSTS with host, host:port, and *.domain', async () => {
    const env = { OUTBOUND_ALLOW_PRIVATE: 'false', OUTBOUND_ALLOWED_HOSTS: 'exact.test, ported.test:8443, *.wild.test' };
    const resolve = async () => [{ address: '172.16.0.5', family: 4 }]; // af-verify-scrub-ignore: deliberate SSRF security fixture
    await expect(resolveTarget(new URL('http://exact.test/'), { env, resolve })).resolves.toMatchObject({ address: '172.16.0.5' }); // af-verify-scrub-ignore: deliberate SSRF security fixture
    await expect(resolveTarget(new URL('https://ported.test:8443/'), { env, resolve })).resolves.toMatchObject({ address: '172.16.0.5' }); // af-verify-scrub-ignore: deliberate SSRF security fixture
    await expect(resolveTarget(new URL('https://ported.test/'), { env, resolve })).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(resolveTarget(new URL('http://sub.wild.test/'), { env, resolve })).resolves.toMatchObject({ address: '172.16.0.5' }); // af-verify-scrub-ignore: deliberate SSRF security fixture
    await expect(resolveTarget(new URL('http://wild.test/'), { env, resolve })).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it('refuses a listed name that points to 169.254.169.254 or link-local', async () => {
    const env = { OUTBOUND_ALLOWED_HOSTS: 'listed.test, *.listed.test, ported.test:8080' };
    for (const url of ['http://listed.test/', 'http://sub.listed.test/', 'http://ported.test:8080/']) {
      await expect(
        resolveTarget(new URL(url), {
          env,
          resolve: async () => [{ address: '169.254.169.254', family: 4 }],
        }),
      ).rejects.toMatchObject({ code: 'blocked_address' });
      await expect(
        resolveTarget(new URL(url), {
          env,
          resolve: async () => [{ address: 'fe80::1', family: 6 }],
        }),
      ).rejects.toMatchObject({ code: 'blocked_address' });
    }
  });

  it('refuses 6to4 and NAT64 forms of private addresses in resolveTarget', async () => {
    for (const address of [
      '2002:0a00:0001::1',
      '2002:ac10:0001::1',
      '2002:c0a8:0101::1',
      '2002:7f00:0001::1',
      '2002:a9fe:a9fe::1',
      '64:ff9b::10.0.0.5', // af-verify-scrub-ignore: deliberate SSRF security fixture
      '64:ff9b::172.16.0.1', // af-verify-scrub-ignore: deliberate SSRF security fixture
      '64:ff9b::192.168.1.1', // af-verify-scrub-ignore: deliberate SSRF security fixture
      '64:ff9b::c0a8:0101',
      '64:ff9b::169.254.169.254',
    ]) {
      await expect(
        resolveTarget(new URL('https://dual.example.test/'), {
          env: { OUTBOUND_ALLOW_PRIVATE: 'false' },
          resolve: async () => [{ address, family: 6 }],
        }),
      ).rejects.toMatchObject({ code: 'blocked_address' });
    }
  });
});

describe('safeFetch (X10)', () => {
  it.each([204, 205, 304])('returns a %i response with an empty body', async (status) => {
    const base = await listen((_req, res) => {
      res.writeHead(status);
      res.end();
    });
    const response = await safeFetch(`${base}/empty`, {
      env: {},
      allowedHosts: ['127.0.0.1'],
      allowedPorts: [new URL(base).port],
    });
    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
    await expect(response.text()).resolves.toBe('');
  });

  it('returns a HEAD response with an empty body', async () => {
    const base = await listen((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    const response = await safeFetch(`${base}/head`, {
      method: 'HEAD',
      env: {},
      allowedHosts: ['127.0.0.1'],
      allowedPorts: [new URL(base).port],
    });
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    await expect(response.text()).resolves.toBe('');
  });

  it('keeps a 200 response body unchanged', async () => {
    const base = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('hello');
    });
    const response = await safeFetch(`${base}/ok`, {
      env: {},
      allowedHosts: ['127.0.0.1'],
      allowedPorts: [new URL(base).port],
    });
    expect(response.status).toBe(200);
    expect(response.body).not.toBeNull();
    await expect(response.text()).resolves.toBe('hello');
  });

  it('follows a safe redirect and returns a bounded Response', async () => {
    const base = await listen((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/ok' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('hello');
    });
    const response = await safeFetch(`${base}/redirect`, {
      env: {},
      allowedHosts: ['127.0.0.1'],
      allowedPorts: [new URL(base).port],
      maxBytes: 1024,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('hello');
  });

  it('pins a non-IP hostname through the all:true lookup path', async () => {
    const port = await listenPort((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pinned');
    });
    const response = await safeFetch(`http://pinned.example.test:${port}/`, {
      env: {},
      allowedHosts: ['pinned.example.test'],
      allowedPorts: [port],
      resolve: async () => [{ address: '127.0.0.1', family: 4 }], // af-verify-scrub-ignore: local SSRF-safe test fixture
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('pinned');
  });

  it('refuses a redirect to a private address', async () => {
    const base = await listen((_req, res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
      res.end();
    });
    await expect(
      safeFetch(`${base}/x`, {
        env: {},
        allowedHosts: ['127.0.0.1'],
        allowedPorts: [80, new URL(base).port],
        resolve: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    ).rejects.toThrow(/private or reserved/);
  });

  it('refuses a redirect that downgrades https to http', () => {
    // Covered by assertRedirectAllowed; the loop uses the same guard per hop.
    expect(() => assertRedirectAllowed(new URL('https://a.test'), new URL('http://a.test'))).toThrow(/downgrades/);
  });

  it('enforces the byte cap', async () => {
    const base = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('x'.repeat(4096));
    });
    await expect(
      safeFetch(`${base}/big`, {
        env: {},
        allowedHosts: ['127.0.0.1'],
        allowedPorts: [new URL(base).port],
        maxBytes: 100,
      }),
    ).rejects.toThrow(/exceeded/);
  });

  it('enforces the redirect limit', async () => {
    const base = await listen((_req, res) => {
      res.writeHead(302, { location: '/loop' });
      res.end();
    });
    await expect(
      safeFetch(`${base}/loop`, {
        env: {},
        allowedHosts: ['127.0.0.1'],
        allowedPorts: [new URL(base).port],
        maxRedirects: 2,
      }),
    ).rejects.toThrow(/Exceeded 2 redirects/);
  });

  it('rejects private literals without an allow-list', async () => {
    await expect(safeFetch('http://127.0.0.1/', { env: { OUTBOUND_ALLOW_PRIVATE: 'false' } })).rejects.toThrow(/private or reserved/);
  });

  it('rejects the metadata service by IPv4-mapped IPv6', async () => {
    await expect(
      safeFetch('http://[::ffff:169.254.169.254]/', { env: {} }),
    ).rejects.toThrow(SafeFetchError);
  });

  it('exposes a machine-readable error code', async () => {
    try {
      await safeFetch('ftp://example.test', { env: {} });
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(SafeFetchError);
      expect((error as SafeFetchError).code).toBe('invalid_protocol');
    }
  });

  it('enforces timeoutMs deadline even when caller passes signal (CORE-019)', async () => {
    let dripTimer: ReturnType<typeof setInterval> | undefined;
    const base = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('start');
      dripTimer = setInterval(() => {
        if (!res.writableEnded) res.write('x');
      }, 30);
      res.on('close', () => {
        if (dripTimer) clearInterval(dripTimer);
      });
    });

    const callerController = new AbortController();
    const started = Date.now();
    try {
      await expect(
        safeFetch(`${base}/slow-drip`, {
          env: {},
          allowedHosts: ['127.0.0.1'],
          allowedPorts: [new URL(base).port],
          timeoutMs: 120,
          signal: callerController.signal,
        }),
      ).rejects.toMatchObject({
        name: 'SafeFetchError',
        code: 'timeout',
      });
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      if (dripTimer) clearInterval(dripTimer);
    }
  });

  it('honors caller signal abort before timeoutMs expires (CORE-019)', async () => {
    const base = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('partial');
    });

    const callerController = new AbortController();
    setTimeout(() => callerController.abort(new Error('caller cancelled')), 40);

    await expect(
      safeFetch(`${base}/hang`, {
        env: {},
        allowedHosts: ['127.0.0.1'],
        allowedPorts: [new URL(base).port],
        timeoutMs: 5_000,
        signal: callerController.signal,
      }),
    ).rejects.toThrow('caller cancelled');
  });

  it('rejects after timeoutMs when name lookup never settles (CORE-102)', async () => {
    const started = Date.now();
    await expect(
      safeFetch('http://hang-dns.example.test/', {
        env: {},
        timeoutMs: 80,
        resolve: () => new Promise(() => {}),
      }),
    ).rejects.toMatchObject({
      name: 'SafeFetchError',
      code: 'timeout',
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('rejects at once on caller abort when name lookup never settles (CORE-102)', async () => {
    const callerController = new AbortController();
    const started = Date.now();
    setTimeout(() => callerController.abort(new Error('lookup cancelled')), 30);

    await expect(
      safeFetch('http://hang-dns.example.test/', {
        env: {},
        timeoutMs: 5_000,
        signal: callerController.signal,
        resolve: () => new Promise(() => {}),
      }),
    ).rejects.toThrow('lookup cancelled');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('rejects after timeoutMs when a redirect hop name lookup never settles (CORE-102)', async () => {
    const port = await listenPort((_req, res) => {
      res.writeHead(302, { location: 'http://hang-hop.example.test/next' });
      res.end();
    });
    const started = Date.now();
    await expect(
      safeFetch(`http://127.0.0.1:${port}/start`, {
        env: {},
        allowedHosts: ['127.0.0.1', 'hang-hop.example.test'],
        allowedPorts: [80, port],
        timeoutMs: 100,
        resolve: (hostname) =>
          hostname === '127.0.0.1'
            ? Promise.resolve([{ address: '127.0.0.1', family: 4 }])
            : new Promise(() => {}),
      }),
    ).rejects.toMatchObject({
      name: 'SafeFetchError',
      code: 'timeout',
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('ignores late lookup rejection and late resolution without unhandled rejection (CORE-102)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    let hits = 0;
    const port = await listenPort((_req, res) => {
      hits += 1;
      res.writeHead(200);
      res.end('ok');
    });

    try {
      await expect(
        safeFetch('http://late-reject.example.test/', {
          env: {},
          timeoutMs: 40,
          resolve: () =>
            new Promise((_resolve, reject) => {
              setTimeout(() => reject(new Error('late dns error')), 80);
            }),
        }),
      ).rejects.toMatchObject({
        name: 'SafeFetchError',
        code: 'timeout',
      });

      const callerController = new AbortController();
      setTimeout(() => callerController.abort(new Error('aborted early')), 30);
      await expect(
        safeFetch(`http://late-resolve.example.test:${port}/`, {
          env: {},
          allowedHosts: ['late-resolve.example.test'],
          allowedPorts: [port],
          timeoutMs: 5_000,
          signal: callerController.signal,
          resolve: () =>
            new Promise((resolve) => {
              setTimeout(() => resolve([{ address: '127.0.0.1', family: 4 }]), 80);
            }),
        }),
      ).rejects.toThrow('aborted early');

      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(hits).toBe(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('tries the next checked address when the first refuses (F40)', async () => {
    const port = await listenPort((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('from-ipv4');
    });
    const response = await safeFetch(`http://multi-addr.example.test:${port}/ok`, {
      env: {},
      allowedHosts: ['multi-addr.example.test'],
      allowedPorts: [port],
      resolve: async () => [
        { address: '::1', family: 6 },
        { address: '127.0.0.1', family: 4 },
      ],
    });
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('from-ipv4');
  });

  it('rejects with one error naming the last fault when all addresses refuse (F40)', async () => {
    const server = createServer((_req, res) => res.end());
    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        resolve((server.address() as AddressInfo).port);
      });
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));

    await expect(
      safeFetch(`http://all-refuse.example.test:${port}/`, {
        env: {},
        allowedHosts: ['all-refuse.example.test'],
        allowedPorts: [port],
        resolve: async () => [
          { address: '::1', family: 6 },
          { address: '127.0.0.1', family: 4 },
        ],
      }),
    ).rejects.toMatchObject({
      code: 'ECONNREFUSED',
      message: expect.stringContaining('127.0.0.1'),
    });
  });

  it('gives the next address a turn when the first never answers, also with a body (F40)', async () => {
    const seen: string[] = [];
    const silent = createNetServer((socket) => {
      seen.push(socket.localAddress!);
      socket.on('error', () => {}).resume();
    });
    const port = await new Promise<number>((resolve) => {
      silent.listen(0, '0.0.0.0', () => resolve((silent.address() as AddressInfo).port));
    });
    try {
      // TLS never completes here, so no request is sent.
      await expect(
        safeFetch(`https://silent.example.test:${port}/`, {
          method: 'POST',
          body: 'x',
          timeoutMs: 600,
          env: {},
          allowedHosts: ['silent.example.test'],
          allowedPorts: [port],
          resolve: async () => [
            { address: '127.0.0.1', family: 4 },
            { address: '127.0.0.2', family: 4 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'timeout' });
      expect(seen).toEqual(['127.0.0.1', '127.0.0.2']);
    } finally {
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  });

  it('tries the next address with a request body when the first refuses (F40)', async () => {
    let received = '';
    const port = await listenPort((req, res) => {
      req.on('data', (chunk) => { received += chunk; });
      req.on('end', () => res.end('ok'));
    });
    const response = await safeFetch(`http://multi-body.example.test:${port}/`, {
      method: 'POST',
      body: 'hello',
      env: {},
      allowedHosts: ['multi-body.example.test'],
      allowedPorts: [port],
      resolve: async () => [
        { address: '127.0.0.2', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
    });
    expect(response.status).toBe(200);
    expect(received).toBe('hello');
  });

  it('does not try a second address after the request was sent (F40)', async () => {
    let hits = 0;
    const port = await listenPort((req) => {
      hits += 1;
      req.socket.destroy();
    });

    await expect(
      safeFetch(`http://sent-fault.example.test:${port}/`, {
        env: {},
        allowedHosts: ['sent-fault.example.test'],
        allowedPorts: [port],
        resolve: async () => [
          { address: '127.0.0.1', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      }),
    ).rejects.toMatchObject({
      code: 'ECONNRESET',
    });
    expect(hits).toBe(1);
  });
});

describe('createPinnedLookup (X10)', () => {
  const target = { address: '192.0.2.2', family: 4 };

  it('returns a single address when all is false', async () => {
    const lookup = createPinnedLookup(target);
    await expect(
      new Promise((resolve, reject) => {
        lookup('pinned.example.test', { all: false }, (err, address, family) => {
          if (err) reject(err);
          else resolve({ address, family });
        });
      }),
    ).resolves.toEqual({ address: '192.0.2.2', family: 4 });
  });

  it('returns an array when all is true', async () => {
    const lookup = createPinnedLookup(target);
    await expect(
      new Promise((resolve, reject) => {
        lookup('pinned.example.test', { all: true }, (err, address) => {
          if (err) reject(err);
          else resolve(address);
        });
      }),
    ).resolves.toEqual([{ address: '192.0.2.2', family: 4 }]);
  });

  it('handles the 2-arg (host, cb) form', async () => {
    const lookup = createPinnedLookup(target);
    await expect(
      new Promise((resolve, reject) => {
        lookup('pinned.example.test', (err, address, family) => {
          if (err) reject(err);
          else resolve({ address, family });
        });
      }),
    ).resolves.toEqual({ address: '192.0.2.2', family: 4 });
  });

  it('returns the pinned address when family matches', async () => {
    const lookup = createPinnedLookup(target);
    await expect(
      new Promise((resolve, reject) => {
        lookup('pinned.example.test', { all: true, family: 4 }, (err, address) => {
          if (err) reject(err);
          else resolve(address);
        });
      }),
    ).resolves.toEqual([{ address: '192.0.2.2', family: 4 }]);
  });

  it('returns an empty array when family mismatches with all: true', async () => {
    const lookup = createPinnedLookup(target);
    await expect(
      new Promise((resolve, reject) => {
        lookup('pinned.example.test', { all: true, family: 6 }, (err, address) => {
          if (err) reject(err);
          else resolve(address);
        });
      }),
    ).resolves.toEqual([]);
  });

  it('raises ENOTFOUND on a scalar family mismatch', async () => {
    const lookup = createPinnedLookup(target);
    const result = await new Promise<{ err: NodeJS.ErrnoException | null }>((resolve) => {
      lookup('pinned.example.test', { all: false, family: 6 }, (err) => {
        resolve({ err });
      });
    });
    expect(result.err?.code).toBe('ENOTFOUND');
  });
});

describe('safeFetch credential headers across redirects (CORE-1)', () => {
  it('drops credential headers when a redirect changes origin', async () => {
    let received: Record<string, string | string[] | undefined> = {};
    const target = await listen((req, res) => {
      received = req.headers;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const redirector = await listen((_req, res) => {
      res.writeHead(302, { location: `${target}/final` });
      res.end();
    });
    const headers = {
      authorization: 'Bearer secret',
      'x-api-key': 'k',
      'x-goog-api-key': 'gk',
      'api-key': 'ak',
      cookie: 'c=1',
      'proxy-authorization': 'Basic proxy',
      'x-trace': 'keep',
      accept: 'application/json',
    };
    const response = await safeFetch(`${redirector}/start`, {
      env: {},
      allowedHosts: ['127.0.0.1'],
      allowedPorts: [new URL(redirector).port, new URL(target).port],
      headers,
    });
    expect(response.status).toBe(200);
    expect(received.authorization).toBeUndefined();
    expect(received.cookie).toBeUndefined();
    expect(received['x-api-key']).toBeUndefined();
    expect(received['x-goog-api-key']).toBeUndefined();
    expect(received['api-key']).toBeUndefined();
    expect(received['proxy-authorization']).toBeUndefined();
    expect(received['x-trace']).toBeUndefined();
    expect(received.accept).toBe('application/json');
    expect(headers.authorization).toBe('Bearer secret');
  });

  it('keeps credential headers on a same-origin redirect', async () => {
    let received: Record<string, string | string[] | undefined> = {};
    const base = await listen((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/final' });
        res.end();
        return;
      }
      received = req.headers;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const response = await safeFetch(`${base}/start`, {
      env: {},
      allowedHosts: ['127.0.0.1'],
      allowedPorts: [new URL(base).port],
      headers: { authorization: 'Bearer secret', 'x-api-key': 'k' },
    });
    expect(response.status).toBe(200);
    expect(received.authorization).toBe('Bearer secret');
    expect(received['x-api-key']).toBe('k');
  });

  it('drops x-my-service-key on cross-origin redirect while keeping accept, and keeps both on same-origin redirect', async () => {
    let crossOriginReceived: Record<string, string | string[] | undefined> = {};
    const target = await listen((req, res) => {
      crossOriginReceived = req.headers;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const redirector = await listen((_req, res) => {
      res.writeHead(302, { location: `${target}/final` });
      res.end();
    });
    const crossOriginRes = await safeFetch(`${redirector}/start`, {
      env: {},
      allowedHosts: ['127.0.0.1'],
      allowedPorts: [new URL(redirector).port, new URL(target).port],
      headers: {
        'x-my-service-key': 'svc-secret',
        accept: 'application/json',
      },
    });
    expect(crossOriginRes.status).toBe(200);
    expect(crossOriginReceived['x-my-service-key']).toBeUndefined();
    expect(crossOriginReceived.accept).toBe('application/json');

    let sameOriginReceived: Record<string, string | string[] | undefined> = {};
    const sameBase = await listen((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/final' });
        res.end();
        return;
      }
      sameOriginReceived = req.headers;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const sameOriginRes = await safeFetch(`${sameBase}/start`, {
      env: {},
      allowedHosts: ['127.0.0.1'],
      allowedPorts: [new URL(sameBase).port],
      headers: {
        'x-my-service-key': 'svc-secret',
        accept: 'application/json',
      },
    });
    expect(sameOriginRes.status).toBe(200);
    expect(sameOriginReceived['x-my-service-key']).toBe('svc-secret');
    expect(sameOriginReceived.accept).toBe('application/json');
  });
});

describe('isBlockedAddress (X10 range checks)', () => {
  it('blocks IPv4 private, reserved and documentation ranges', () => {
    for (const address of [
      '0.0.0.0',
      '10.1.2.3', // af-verify-scrub-ignore: deliberate SSRF security fixture
      '100.64.0.1', // af-verify-scrub-ignore: deliberate SSRF security fixture
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1', // af-verify-scrub-ignore: deliberate SSRF security fixture
      '172.31.255.255', // af-verify-scrub-ignore: deliberate SSRF security fixture
      '192.0.2.10',
      '192.168.1.1', // af-verify-scrub-ignore: deliberate SSRF security fixture
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.5',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
    ]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
  });

  it('allows public IPv4', () => {
    expect(isBlockedAddress('1.1.1.1')).toBe(false);
    expect(isBlockedAddress('93.184.216.34')).toBe(false);
  });

  it('blocks IPv6 loopback, ULA, link-local, site-local, multicast and documentation', () => {
    for (const address of [
      '::',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fec0::1',
      'feff:ffff::1',
      'ff02::1',
      '2001:db8::1',
    ]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
    expect(isBlockedAddress('2606:4700:4700::1111')).toBe(false);
  });

  it('blocks IPv4-mapped and IPv4-translated loopback/private addresses', () => {
    expect(isBlockedAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedAddress('::ffff:10.0.0.1')).toBe(true); // af-verify-scrub-ignore: deliberate SSRF security fixture
    expect(isBlockedAddress('::ffff:169.254.169.254')).toBe(true);
    expect(isBlockedAddress('::ffff:1.1.1.1')).toBe(false);

    expect(isBlockedAddress('::ffff:0:127.0.0.1')).toBe(true);
    expect(isBlockedAddress('::ffff:0:10.0.0.1')).toBe(true); // af-verify-scrub-ignore: deliberate SSRF security fixture
    expect(isBlockedAddress('::ffff:0:169.254.169.254')).toBe(true);
    expect(isBlockedAddress('::ffff:0:0:0')).toBe(true);
    expect(isBlockedAddress('::ffff:0:1.1.1.1')).toBe(false);
  });

  it('blocks NAT64 with an embedded private address', () => {
    expect(isBlockedAddress('64:ff9b::127.0.0.1')).toBe(true);
    expect(isBlockedAddress('64:ff9b::10.0.0.5')).toBe(true); // af-verify-scrub-ignore: deliberate SSRF security fixture
    expect(isBlockedAddress('64:ff9b::8.8.8.8')).toBe(false);
    expect(isBlockedAddress('64:ff9b:1::1')).toBe(true);
  });

  it('blocks 6to4 with an embedded private address', () => {
    expect(isBlockedAddress('2002:7f00:1::1')).toBe(true);
    expect(isBlockedAddress('2002:0a00:1::1')).toBe(true);
    expect(isBlockedAddress('2002:0808:0808::1')).toBe(false);
  });

  it('blocks Teredo with embedded private server or XOR-obfuscated client address', () => {
    // Server 127.0.0.1 (7f00:0001), client 1.1.1.1 (fefe:fefe)
    expect(isBlockedAddress('2001:0:7f00:1::fefe:fefe')).toBe(true);
    // Server 8.8.8.8 (0808:0808), client 127.0.0.1 (80ff:fffe)
    expect(isBlockedAddress('2001:0:808:808::80ff:fffe')).toBe(true);
    // Server 8.8.8.8 (0808:0808), client 10.0.0.1 (f5ff:fffe) // af-verify-scrub-ignore: deliberate SSRF security fixture
    expect(isBlockedAddress('2001:0:808:808::f5ff:fffe')).toBe(true);
    // Server 8.8.8.8 (0808:0808), client 192.168.1.1 (3f57:fefe) // af-verify-scrub-ignore: deliberate SSRF security fixture
    expect(isBlockedAddress('2001:0:808:808::3f57:fefe')).toBe(true);
    // Server 8.8.8.8 (0808:0808), client 1.1.1.1 (fefe:fefe)
    expect(isBlockedAddress('2001:0:808:808::fefe:fefe')).toBe(false);
  });

  it('blocks unparseable input', () => {
    expect(isBlockedAddress('not-an-ip')).toBe(true);
    expect(isBlockedAddress('999.1.1.1')).toBe(true);
  });
});

describe('assertPublicUrl (X10)', () => {
  it('accepts http(s) with standard ports', () => {
    expect(assertPublicUrl('https://example.test/path').toString()).toBe('https://example.test/path');
    expect(assertPublicUrl('http://example.test:80/').toString()).toBe('http://example.test/');
    expect(assertPublicUrl('https://example.test:443/').toString()).toBe('https://example.test/');
  });

  it('strips the fragment', () => {
    expect(assertPublicUrl('https://example.test/a#b').hash).toBe('');
  });

  it('rejects non-http protocols, credentials and odd ports', () => {
    expect(() => assertPublicUrl('file:///etc/passwd')).toThrow(SafeFetchError);
    expect(() => assertPublicUrl('ftp://example.test')).toThrow(/http/i);
    expect(() => assertPublicUrl('https://user:pass@example.test')).toThrow(/credentials/);
    expect(() => assertPublicUrl('https://example.test:8080')).toThrow(/not allowed/);
    expect(assertPublicUrl('https://example.test:8080', { allowedPorts: [8080] }).port).toBe('8080');
    expect(() => assertPublicUrl('not a url')).toThrow(SafeFetchError);
  });
});

describe('assertRedirectAllowed (X10)', () => {
  it('rejects https → http downgrades', () => {
    expect(() => assertRedirectAllowed(new URL('https://example.test/a'), new URL('http://example.test/b'))).toThrow(
      /downgrades/,
    );
  });

  it('allows same-scheme and http → https redirects', () => {
    expect(() => assertRedirectAllowed(new URL('https://example.test/a'), new URL('https://other.test/b'))).not.toThrow();
    expect(() => assertRedirectAllowed(new URL('http://example.test/a'), new URL('https://other.test/b'))).not.toThrow();
  });
});

describe('allowLoopback: false with egress: private (buffered)', () => {
  it.each([
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
  ])('refuses %s in safeFetch when egress is private and allowLoopback is false', async (targetUrl) => {
    await expect(
      safeFetch(targetUrl, { egress: 'private', allowLoopback: false }),
    ).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it('refuses a name that resolves first to a private address and then loopback without connecting', async () => {
    const requestSpy = vi.spyOn(http, 'request');
    try {
      await expect(
        safeFetch('http://mixed.example.test/', {
          egress: 'private',
          allowLoopback: false,
          resolve: async () => [
            { address: '10.0.0.5', family: 4 }, // af-verify-scrub-ignore: deliberate SSRF security fixture
            { address: '127.0.0.1', family: 4 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'blocked_address' });
      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      requestSpy.mockRestore();
    }
  });

  it('allows private addresses and refuses redirects to loopback in safeFetch', async () => {
    await expect(
      resolveTarget(new URL('http://private.example.test/'), {
        egress: 'private',
        allowLoopback: false,
        resolve: async () => [{ address: '10.0.0.5', family: 4 }], // af-verify-scrub-ignore: deliberate SSRF security fixture
      }),
    ).resolves.toMatchObject({ address: '10.0.0.5' }); // af-verify-scrub-ignore: deliberate SSRF security fixture

    const requestSpy = vi.spyOn(http, 'request').mockImplementationOnce(((_opts: unknown, cb?: (res: http.IncomingMessage) => void) => {
      const outgoing = new PassThrough() as unknown as http.ClientRequest & {
        setTimeout: (ms: number, fn?: () => void) => unknown;
      };
      outgoing.setTimeout = () => outgoing;
      outgoing.end = (() => {
        queueMicrotask(() => {
          const stream = new PassThrough();
          const res = stream as unknown as http.IncomingMessage;
          res.statusCode = 302;
          res.rawHeaders = ['Location', 'http://127.0.0.1/admin'];
          res.headers = { location: 'http://127.0.0.1/admin' };
          cb?.(res);
          stream.end();
        });
        return outgoing;
      }) as typeof outgoing.end;
      return outgoing;
    }) as typeof http.request);

    try {
      await expect(
        safeFetch('http://private.example.test/start', {
          egress: 'private',
          allowLoopback: false,
          resolve: async (host) =>
            host === 'private.example.test'
              ? [{ address: '10.0.0.5', family: 4 }] // af-verify-scrub-ignore: deliberate SSRF security fixture
              : [{ address: host, family: 4 }],
        }),
      ).rejects.toMatchObject({ code: 'blocked_address' });
      expect(requestSpy).toHaveBeenCalledTimes(1);
    } finally {
      requestSpy.mockRestore();
    }
  });

  it('keeps default egress: private allowing loopback when allowLoopback is omitted', async () => {
    const base = await listen((_req, res) => res.end('ok'));
    const res = await safeFetch(base, {
      egress: 'private',
      allowedPorts: [new URL(base).port],
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });
});