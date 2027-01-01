import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  assertPublicUrl, assertRedirectAllowed, createPinnedLookup, CROSS_ORIGIN_ALLOWED_HEADERS, requestAcrossTargets, resolveTargets, SafeFetchError,
  type ResolvedTarget,
} from './safeFetch.js';

const MAX_REDIRECTS = 20;
const CROSS_ORIGIN_ALLOWED_HEADER_SET = new Set(CROSS_ORIGIN_ALLOWED_HEADERS);

export interface GuardedFetchOptions {
  egress?: 'public' | 'private' | 'any';
  allowLoopback?: boolean;
  /** Explicit host allow-list; defaults to `OUTBOUND_ALLOWED_HOSTS` (or `SCRAPER_ALLOWED_INTERNAL_HOSTS`). */
  allowedHosts?: Iterable<string>;
  env?: NodeJS.ProcessEnv;
  allowedPorts?: Iterable<number | string>;
  connectTimeoutMs?: number;
  /** Injectable resolver for tests. */
  resolve?: (hostname: string) => Promise<{ address: string; family: number }[]>;
}

function requestOnce(target: ResolvedTarget, source: Request, signal: AbortSignal, connected: () => void): Promise<Response> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const transport = target.url.protocol === 'https:' ? https : http;
    const headers = new Headers(source.headers);
    headers.delete('host');
    if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip, deflate, br');
    // Node frames no body by default for DELETE and OPTIONS: the server would read none of it.
    if (source.body && !headers.has('content-length')) headers.set('transfer-encoding', 'chunked');
    const request = transport.request({
      protocol: target.url.protocol,
      hostname: target.url.hostname.replace(/^\[|\]$/g, ''),
      port: target.url.port || undefined,
      path: `${target.url.pathname}${target.url.search}`,
      method: source.method,
      headers: Object.fromEntries(headers),
      lookup: createPinnedLookup(target),
      agent: false,
    });
    let incoming: http.IncomingMessage | undefined;
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener('abort', abort);
    };
    const settleReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const abort = () => {
      incoming?.destroy(signal.reason);
      request.destroy(signal.reason);
      settleReject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    request.on('socket', (socket) => {
      socket.once(target.url.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
        connected();
        if (source.body) {
          void pipeline(Readable.fromWeb(source.body as Parameters<typeof Readable.fromWeb>[0]), request).catch((error: unknown) => {
            request.destroy(error instanceof Error ? error : new Error(String(error)));
            settleReject(error);
          });
        }
      });
    });
    request.on('error', (error) => {
      settleReject(error);
    });
    request.on('upgrade', (response, socket) => {
      socket.destroy();
      response.destroy();
      request.destroy();
      settleReject(new SafeFetchError('invalid_response', 'HTTP 101 Switching Protocols is not supported'));
    });
    request.on('response', (response) => {
      try {
        incoming = response;
        response.once('close', cleanup);
        const responseHeaders = new Headers();
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          responseHeaders.append(response.rawHeaders[index]!, response.rawHeaders[index + 1]!);
        }
        const status = response.statusCode!;
        if (status === 101) {
          throw new SafeFetchError('invalid_response', 'HTTP 101 Switching Protocols is not supported');
        }
        const nullBody = source.method === 'HEAD' || [204, 205, 304].includes(status);
        let body: Readable = response;
        const encoding = responseHeaders.get('content-encoding');
        if (!nullBody && ['gzip', 'deflate', 'br'].includes(encoding ?? '')) {
          const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress() : createInflate();
          response.on('error', (error) => decoder.destroy(error));
          decoder.once('close', () => response.destroy());
          body = response.pipe(decoder);
        }
        const result = new Response(nullBody ? null : Readable.toWeb(body) as ReadableStream<Uint8Array>, {
          status,
          statusText: response.statusMessage,
          headers: responseHeaders,
        });
        if (nullBody) response.resume();
        if (!settled) {
          settled = true;
          resolve(result);
        }
      } catch (error) {
        response.destroy();
        request.destroy();
        settleReject(
          error instanceof SafeFetchError
            ? error
            : new SafeFetchError('invalid_response', error instanceof Error ? error.message : String(error)),
        );
      }
    });
    if (!source.body) request.end();
  });
}

export function createGuardedFetch(options: GuardedFetchOptions = {}): typeof fetch {
  if (options.connectTimeoutMs !== undefined && (!Number.isFinite(options.connectTimeoutMs) || options.connectTimeoutMs < 0)) {
    throw new RangeError('connectTimeoutMs must be a non-negative finite number');
  }
  return createGuardedFetchWithConnectTimeout(options, () => options.connectTimeoutMs);
}

/** @internal */
export function createGuardedFetchWithConnectTimeout(
  options: GuardedFetchOptions,
  connectTimeout: (remaining: number) => number | undefined,
): typeof fetch {
  const allowedPorts = [...(options.allowedPorts ?? [80, 443])];
  const allowedHosts = options.allowedHosts && [...options.allowedHosts];
  return async (input, init) => {
    let request = new Request(input, init);
    let redirected = false;
    let redirects = 0;
    const visited = new Set<string>();
    for (;;) {
      request.signal.throwIfAborted();
      const url = assertPublicUrl(request.url, { allowedPorts });
      if (visited.has(`${request.method} ${url.href}`)) throw new SafeFetchError('redirect_loop', 'Redirect loop detected');
      visited.add(`${request.method} ${url.href}`);
      const targets = await new Promise<ResolvedTarget[]>((resolve, reject) => {
        const abort = () => reject(request.signal.reason);
        request.signal.addEventListener('abort', abort, { once: true });
        void resolveTargets(url, {
          egress: options.egress,
          allowLoopback: options.allowLoopback,
          allowedHosts,
          env: options.env,
          resolve: options.resolve,
        }).then(resolve, reject).finally(() => {
          request.signal.removeEventListener('abort', abort);
        });
      });
      request.signal.throwIfAborted();
      const replay = request.body ? request.clone() : request;
      const response = await requestAcrossTargets(
        targets, request.signal, (index) => connectTimeout(targets.length - index),
        (target, signal, connected) => requestOnce(target, request, signal, connected),
      ).catch((error: unknown) => {
        if (replay !== request) void replay.body?.cancel().catch(() => {});
        throw error;
      });
      const location = response.headers.get('location');
      if (![301, 302, 303, 307, 308].includes(response.status) || !location || request.redirect === 'manual') {
        if (replay !== request) void replay.body?.cancel().catch(() => {});
        Object.defineProperties(response, { url: { value: url.href }, redirected: { value: redirected }, type: { value: 'basic' } });
        return response;
      }
      void response.body?.cancel().catch(() => {});
      if (request.redirect === 'error') {
        if (replay !== request) void replay.body?.cancel().catch(() => {});
        throw new TypeError('Redirect forbidden by request redirect mode');
      }
      if (redirects >= MAX_REDIRECTS) {
        if (replay !== request) void replay.body?.cancel().catch(() => {});
        throw new SafeFetchError('too_many_redirects', `Exceeded ${MAX_REDIRECTS} redirects`);
      }
      redirects += 1;
      const next = assertPublicUrl(new URL(location, url).href, { allowedPorts });
      assertRedirectAllowed(url, next);
      const headers = new Headers(request.headers);
      if (next.origin !== url.origin) {
        for (const name of [...headers.keys()]) {
          if (!CROSS_ORIGIN_ALLOWED_HEADER_SET.has(name.toLowerCase())) {
            headers.delete(name);
          }
        }
      }
      const dropBody = response.status === 303 && !['GET', 'HEAD'].includes(request.method)
        || [301, 302].includes(response.status) && request.method === 'POST';
      if (dropBody) {
        for (const name of ['content-length', 'content-type', 'content-encoding', 'content-language', 'content-location']) headers.delete(name);
        if (replay !== request) void replay.body?.cancel().catch(() => {});
      }
      request = new Request(next, {
        method: dropBody ? 'GET' : request.method,
        headers,
        body: dropBody ? undefined : replay.body,
        signal: request.signal,
        redirect: request.redirect,
        ...(!dropBody && replay.body ? { duplex: 'half' } : {}),
      });
      redirected = true;
    }
  };
}
