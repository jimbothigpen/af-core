import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  assertPublicUrl, assertRedirectAllowed, createPinnedLookup, resolveTarget, SafeFetchError,
  type ResolvedTarget,
} from './safeFetch.js';

export interface GuardedFetchOptions {
  egress?: 'public' | 'private' | 'any';
  allowedPorts?: Iterable<number | string>;
  connectTimeoutMs?: number;
}

function requestOnce(target: ResolvedTarget, source: Request, connectTimeoutMs?: number): Promise<Response> {
  return new Promise((resolve, reject) => {
    const signal = source.signal;
    signal.throwIfAborted();
    const transport = target.url.protocol === 'https:' ? https : http;
    const headers = new Headers(source.headers);
    headers.delete('host');
    if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip, deflate, br');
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    let incoming: http.IncomingMessage | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      incoming?.destroy(signal.reason);
      request.destroy(signal.reason);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    if (connectTimeoutMs !== undefined) {
      timer = setTimeout(() => {
        const error = new SafeFetchError('timeout', `Connection timed out after ${connectTimeoutMs}ms`);
        request.destroy(error);
        reject(error);
      }, connectTimeoutMs);
      timer.unref();
    }
    request.on('socket', (socket) => {
      socket.once(target.url.protocol === 'https:' ? 'secureConnect' : 'connect', () => clearTimeout(timer));
    });
    request.on('error', (error) => {
      cleanup();
      reject(error);
    });
    request.on('response', (response) => {
      incoming = response;
      clearTimeout(timer);
      response.once('close', cleanup);
      const responseHeaders = new Headers();
      for (let index = 0; index < response.rawHeaders.length; index += 2) {
        responseHeaders.append(response.rawHeaders[index]!, response.rawHeaders[index + 1]!);
      }
      const status = response.statusCode!;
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
      resolve(result);
    });
    if (source.body) {
      void pipeline(Readable.fromWeb(source.body as Parameters<typeof Readable.fromWeb>[0]), request).catch((error: unknown) => {
        request.destroy(error instanceof Error ? error : new Error(String(error)));
        reject(error);
      });
    } else request.end();
  });
}

export function createGuardedFetch(options: GuardedFetchOptions = {}): typeof fetch {
  const allowedPorts = [...(options.allowedPorts ?? [80, 443])];
  if (options.connectTimeoutMs !== undefined && (!Number.isFinite(options.connectTimeoutMs) || options.connectTimeoutMs < 0)) {
    throw new RangeError('connectTimeoutMs must be a non-negative finite number');
  }
  return async (input, init) => {
    let request = new Request(input, init);
    let redirected = false;
    const visited = new Set<string>();
    for (;;) {
      request.signal.throwIfAborted();
      const url = assertPublicUrl(request.url, { allowedPorts });
      if (visited.has(`${request.method} ${url.href}`)) throw new SafeFetchError('redirect_loop', 'Redirect loop detected');
      visited.add(`${request.method} ${url.href}`);
      const target = await new Promise<ResolvedTarget>((resolve, reject) => {
        const abort = () => reject(request.signal.reason);
        request.signal.addEventListener('abort', abort, { once: true });
        void resolveTarget(url, { egress: options.egress ?? 'public', env: {}, allowedHosts: [] }).then(resolve, reject).finally(() => {
          request.signal.removeEventListener('abort', abort);
        });
      });
      request.signal.throwIfAborted();
      const replay = request.body ? request.clone() : request;
      const response = await requestOnce(target, request, options.connectTimeoutMs);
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
      const next = assertPublicUrl(new URL(location, url).href, { allowedPorts });
      assertRedirectAllowed(url, next);
      const headers = new Headers(request.headers);
      if (next.origin !== url.origin) {
        for (const name of ['authorization', 'cookie', 'x-api-key', 'proxy-authorization']) headers.delete(name);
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
