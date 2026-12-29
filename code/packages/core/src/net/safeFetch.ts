/**
 * SSRF-guarded outbound fetch for `@agent-fabric/core/net`.
 *
 * Plain `fetch` follows redirects to private ranges, resolves DNS twice
 * (rebinding) and buffers unbounded bodies. `safeFetch`:
 *
 * - accepts http/https only, no credentials, standard ports only;
 * - resolves every A/AAAA record and rejects the request if any address is
 *   private/reserved (IPv4, IPv6, IPv4-mapped, NAT64, 6to4, loopback, ULA,
 *   link-local, multicast, documentation ranges);
 * - connects to the validated address (DNS pinning via a `lookup` override),
 *   closing the rebinding window;
 * - re-validates every redirect hop, refuses `https → http` downgrades;
 * - caps the response body (default 512 KiB) and the total time (default 15 s).
 *
 * Private and loopback destinations are allowed unless blocked: by the saved
 * setting `outbound.allowPrivate`, else by `OUTBOUND_ALLOW_PRIVATE=false`. A
 * caller's `egress` wins over both. When blocked, `outbound.allowedHosts` or
 * `OUTBOUND_ALLOWED_HOSTS` lists the hosts that may still be called. The
 * deprecated `SCRAPER_` aliases warn once. Metadata and link-local
 * destinations remain forbidden in every egress mode and host allow-list.
 */

import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { getEnvBool, getEnvOrFile } from '../config/env.js';
import { getSavedOutboundSettings, type OutboundSettings } from '../config/outbound.js';

export const DEFAULT_MAX_REDIRECTS = 5;
export const DEFAULT_MAX_BYTES = 512 * 1024;
export const DEFAULT_TIMEOUT_MS = 15_000;

export class SafeFetchError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SafeFetchError';
    this.code = code;
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** IPv4 ranges that must never be fetched (host, prefix length). */
const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8], // af-verify-scrub-ignore: deliberate SSRF security blocklist
  ['100.64.0.0', 10], // af-verify-scrub-ignore: deliberate SSRF security blocklist
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12], // af-verify-scrub-ignore: deliberate SSRF security blocklist
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16], // af-verify-scrub-ignore: deliberate SSRF security blocklist
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

export const blockedAddressRanges: readonly string[] = Object.freeze([
  ...BLOCKED_V4.map(([base, prefix]) => `${base}/${prefix}`),
  '::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8',
  '2001:db8::/32', '100::/64', '64:ff9b:1::/48', '::ffff:0:0/96', '2001::/32',
]);

export const metadataHosts: readonly string[] = Object.freeze([
  'metadata.google.internal', 'metadata.goog', 'instance-data', 'instance-data.ec2.internal', // af-verify-scrub-ignore: deliberate SSRF security blocklist
  '169.254.169.254', '169.254.170.2', '100.100.100.200', 'fd00:ec2::254', // af-verify-scrub-ignore: deliberate SSRF security blocklist
]);

export function parseIpLiteral(text: string): { family: 4 | 6; bytes: Uint8Array; canonical: string } | null {
  if (text.includes('%')) return null;
  const family = isIP(text);
  if (family === 4) {
    const value = v4ToInt(text);
    if (value === null) return null;
    const bytes = new Uint8Array([value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
    return { family, bytes, canonical: [...bytes].join('.') };
  }
  if (family !== 6) return null;
  const groups = v6ToGroups(text);
  if (!groups) return null;
  const bytes = new Uint8Array(groups.flatMap((group) => [group >>> 8, group & 255]));
  const canonical = new URL(`http://[${text}]/`).hostname.slice(1, -1);
  return { family, bytes, canonical };
}

function v4ToInt(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

function isBlockedV4(address: string): boolean {
  const value = v4ToInt(address);
  if (value === null) return true;
  return BLOCKED_V4.some(([base, prefix]) => {
    const baseValue = v4ToInt(base);
    if (baseValue === null) return false;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (value & mask) === (baseValue & mask);
  });
}

/** Expands an IPv6 address to eight 16-bit groups, or `null` when malformed. */
function v6ToGroups(address: string): number[] | null {
  let text = address;
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  const halves = text.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (segment === '') return [];
    const groups: number[] = [];
    for (const group of segment.split(':')) {
      if (group === '') return null;
      if (group.includes('.')) {
        // Embedded IPv4 tail (e.g. ::ffff:192.0.2.1).
        const value = v4ToInt(group);
        if (value === null) return null;
        groups.push((value >>> 16) & 0xffff, value & 0xffff);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      groups.push(Number.parseInt(group, 16));
    }
    return groups;
  };

  const head = parseGroups(halves[0] ?? '');
  const tail = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
  if (head === null || tail === null) return null;

  const total = head.length + tail.length;
  if (halves.length === 2) {
    if (total > 8) return null;
    return [...head, ...new Array<number>(8 - total).fill(0), ...tail];
  }
  if (total !== 8) return null;
  return head;
}

function groupsV4(groups: number[], index: number): string {
  const high = groups[index]!;
  const low = groups[index + 1]!;
  return `${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`;
}

function allZero(groups: number[], from: number, to: number): boolean {
  for (let index = from; index < to; index += 1) if (groups[index] !== 0) return false;
  return true;
}

/** True when an address must not be fetched. Unparseable input is blocked. */
export function isBlockedAddress(address: string): boolean {
  return addressBlocked(address, 'public');
}

function addressBlocked(
  address: string,
  egress: 'public' | 'private' | 'any',
  allowLoopback: boolean = egress !== 'public',
): boolean {
  const parsed = parseIpLiteral(address);
  if (!parsed) return true;
  if (metadataHosts.includes(parsed.canonical)) return true;
  const checkV4 = (text: string): boolean => {
    if (metadataHosts.includes(text) || text.startsWith('169.254.')) return true;
    const value = v4ToInt(text)!;
    if (((value & 0xff000000) >>> 0) === 0x7f000000) return !allowLoopback;
    if (egress === 'any') return false;
    if (egress === 'private' && BLOCKED_V4.some(([base, prefix]) => {
      if (!['10.0.0.0', '100.64.0.0', '172.16.0.0', '192.168.0.0'].includes(base)) return false; // af-verify-scrub-ignore: deliberate SSRF security blocklist
      const mask = (0xffffffff << (32 - prefix)) >>> 0;
      return (value & mask) === (v4ToInt(base)! & mask);
    })) return false;
    return isBlockedV4(text);
  };
  const family = parsed.family;
  if (family === 4) return checkV4(parsed.canonical);

  const groups = v6ToGroups(address);
  if (!groups) return true;
  const g0 = groups[0]!;

  if ((g0 & 0xffc0) === 0xfe80) return true;
  if (allZero(groups, 0, 7) && groups[7] === 1) return !allowLoopback;
  if (egress !== 'public' && ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfec0)) return false;
  if (allZero(groups, 0, 8)) return egress !== 'any';
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfec0) return true;
  if ((g0 & 0xff00) === 0xff00) return egress !== 'any';
  if (g0 === 0x2001 && groups[1] === 0x0db8) return egress !== 'any';
  if (g0 === 0x0100 && allZero(groups, 1, 4)) return egress !== 'any';

  // IPv4-mapped ::ffff:0:0/96, IPv4-translated ::ffff:0:0:0/96, and deprecated IPv4-compatible ::/96.
  if (allZero(groups, 0, 5) && (groups[5] === 0xffff || groups[5] === 0)) {
    if (groups[5] === 0 && allZero(groups, 6, 8)) return true;
    return checkV4(groupsV4(groups, 6));
  }
  if (allZero(groups, 0, 4) && groups[4] === 0xffff && groups[5] === 0) {
    return checkV4(groupsV4(groups, 6));
  }
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48.
  if (g0 === 0x0064 && groups[1] === 0xff9b) {
    if (groups[2] === 0x0001) return true;
    if (allZero(groups, 2, 6)) return checkV4(groupsV4(groups, 6));
  }
  // 6to4 2002::/16 embeds the IPv4 address in groups 1–2.
  if (g0 === 0x2002) return checkV4(groupsV4(groups, 1));
  // Teredo 2001::/32 embeds the server IPv4 in groups 2–3 and XOR-obfuscated client IPv4 in groups 6–7.
  if (g0 === 0x2001 && groups[1] === 0x0000) {
    const server = groupsV4(groups, 2);
    const client = groupsV4([groups[6]! ^ 0xffff, groups[7]! ^ 0xffff], 0);
    return checkV4(server) || checkV4(client);
  }
  return false;
}

const warnedAliases = new Set<string>();

/** The value of a deprecated alias, with one warning when it is in use. */
function legacyValue(name: string, replacement: string, env: NodeJS.ProcessEnv): string | undefined {
  const value = getEnvOrFile(name, env);
  if (value && !warnedAliases.has(name)) {
    warnedAliases.add(name);
    console.warn(`${name} is deprecated; use ${replacement}`);
  }
  return value;
}

function allowPrivateByEnv(env: NodeJS.ProcessEnv): boolean {
  if (getEnvOrFile('OUTBOUND_ALLOW_PRIVATE', env)?.trim()) return getEnvBool('OUTBOUND_ALLOW_PRIVATE', true, env);
  legacyValue('SCRAPER_ALLOW_INTERNAL_URLS', 'OUTBOUND_ALLOW_PRIVATE', env);
  return getEnvBool('SCRAPER_ALLOW_INTERNAL_URLS', true, env);
}

function allowedHosts(env: NodeJS.ProcessEnv, saved: string | undefined): string[] {
  const raw =
    saved ??
    getEnvOrFile('OUTBOUND_ALLOWED_HOSTS', env) ??
    legacyValue('SCRAPER_ALLOWED_INTERNAL_HOSTS', 'OUTBOUND_ALLOWED_HOSTS', env) ??
    '';
  return raw
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
}

function parseAllowedHostPattern(entry: string): { host: string; port?: string } | null {
  const raw = entry.trim().toLowerCase();
  if (!raw) return null;

  let patternHost: string;
  let patternPort: string | undefined;

  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    if (close === -1) return null;
    patternHost = raw.slice(1, close);
    const rest = raw.slice(close + 1);
    if (rest === '') {
      patternPort = undefined;
    } else if (rest.startsWith(':') && /^\d+$/.test(rest.slice(1))) {
      patternPort = rest.slice(1);
    } else {
      return null;
    }
  } else {
    const firstColon = raw.indexOf(':');
    if (firstColon === -1) {
      patternHost = raw;
    } else if (raw.indexOf(':', firstColon + 1) === -1) {
      patternHost = raw.slice(0, firstColon);
      const portPart = raw.slice(firstColon + 1);
      if (!/^\d+$/.test(portPart)) return null;
      patternPort = portPart;
    } else {
      patternHost = raw;
    }
  }

  patternHost = patternHost.replace(/\.$/, '');
  if (!patternHost) return null;
  return { host: patternHost, port: patternPort };
}

function isHostAllowed(host: string, port: string, entries: Iterable<string>): boolean {
  for (const entry of entries) {
    const parsed = parseAllowedHostPattern(entry);
    if (!parsed) continue;
    if (parsed.port !== undefined && parsed.port !== port) continue;
    if (parsed.host.startsWith('*.')) {
      const domain = parsed.host.slice(2);
      if (!domain || domain.includes('*') || isIP(host) !== 0) continue;
      if (host.endsWith(`.${domain}`) && host.length > domain.length + 1) return true;
      continue;
    }
    if (parsed.host === host) return true;
  }
  return false;
}

/** Validates scheme, credentials, port and hash; returns a normalized URL. */
export function assertPublicUrl(raw: string, options: { allowedPorts?: Iterable<number | string> } = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SafeFetchError('invalid_url', 'URL must be absolute');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SafeFetchError('invalid_protocol', 'Only http(s) URLs may be fetched');
  }
  if (url.username || url.password) {
    throw new SafeFetchError('invalid_url', 'URL must not contain credentials');
  }
  const allowedPorts = new Set([...(options.allowedPorts ?? [80, 443])].map((port) => String(port)));
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (!allowedPorts.has(port)) {
    throw new SafeFetchError('invalid_port', `Port ${port} is not allowed`);
  }
  url.hash = '';
  return url;
}

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  maxRedirects?: number;
  maxBytes?: number;
  onResponseChunk?: (chunk: Uint8Array, headers: Headers, status: number) => boolean;
  timeoutMs?: number;
  egress?: 'public' | 'private' | 'any';
  allowLoopback?: boolean;
  allowPrivate?: boolean;
  /** Explicit host allow-list; defaults to `OUTBOUND_ALLOWED_HOSTS` (or `SCRAPER_ALLOWED_INTERNAL_HOSTS`). */
  allowedHosts?: Iterable<string>;
  env?: NodeJS.ProcessEnv;
  /** External abort signal (combined with the internal timeout). */
  signal?: AbortSignal;
  /** Extra ports allowed by the caller (default: standard 80/443 only). */
  allowedPorts?: Iterable<number | string>;
  /** Injectable resolver for tests. */
  resolve?: (hostname: string) => Promise<{ address: string; family: number }[]>;
}

export interface ResolvedTarget {
  url: URL;
  address: string;
  family: number;
}

/**
 * Builds a `net.SocketConnectOpts['lookup']` that pins every connection to a
 * single address/family. Honors `options.all` and `options.family` in every
 * call form Node uses, including the `all: true` array callback on modern
 * Node where `autoSelectFamily` is enabled by default.
 *
 * The returned function matches the `LookupFunction` signature:
 *   (hostname, options | callback, callback?) => void
 */
export function createPinnedLookup(target: Pick<ResolvedTarget, 'address' | 'family'>) {
  const pinnedFamily: number = target.family;

  type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

  return (
    _hostname: string,
    optionsOrCallback: LookupOptions | number | LookupCallback | undefined,
    callback?: LookupCallback,
  ): void => {
    // Normalize to (opts, cb).
    let opts: LookupOptions | undefined;
    let cb: LookupCallback;

    if (typeof optionsOrCallback === 'function') {
      // 2-arg form: lookup(hostname, callback)
      cb = optionsOrCallback;
      opts = undefined;
    } else if (typeof optionsOrCallback === 'number') {
      // legacy: lookup(hostname, family, callback)
      opts = { family: optionsOrCallback };
      cb = callback!;
    } else if (optionsOrCallback !== null && typeof optionsOrCallback === 'object') {
      opts = optionsOrCallback;
      cb = callback!;
    } else {
      // undefined: lookup(hostname, undefined, callback)
      cb = callback!;
      opts = undefined;
    }

    const rawFamily = opts?.family;
    // dns.LookupOptions allows 'IPv4' | 'IPv6' strings, interpreted as 4 | 6.
    const family = rawFamily === 'IPv4' ? 4 : rawFamily === 'IPv6' ? 6 : rawFamily;
    const all = opts?.all === true;

    if (all) {
      // Node expects an array of addresses when all: true.
      const mismatch = (family === 4 || family === 6) && family !== pinnedFamily;
      cb(null, mismatch ? [] : [{ address: target.address, family: pinnedFamily }]);
    } else {
      const mismatch = (family === 4 || family === 6) && family !== pinnedFamily;
      if (mismatch) {
        const err = new Error(`No pinned address for IPv${family}`) as NodeJS.ErrnoException;
        err.code = 'ENOTFOUND';
        cb(err, []);
      } else {
        cb(null, target.address, pinnedFamily);
      }
    }
  };
}

/** Rejects a redirect that downgrades https to http. */
export function assertRedirectAllowed(from: URL, to: URL): void {
  if (from.protocol === 'https:' && to.protocol !== 'https:') {
    throw new SafeFetchError('insecure_redirect', 'Refusing a redirect that downgrades https to http');
  }
}

async function defaultResolve(hostname: string): Promise<{ address: string; family: number }[]> {
  if (isIP(hostname) !== 0) {
    return [{ address: hostname, family: isIP(hostname) }];
  }
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({ address: record.address, family: record.family }));
}

export async function resolveTargets(url: URL, options: SafeFetchOptions = {}): Promise<ResolvedTarget[]> {
  const env = options.env ?? process.env;
  let saved: OutboundSettings;
  try {
    saved = await getSavedOutboundSettings();
  } catch {
    throw new SafeFetchError('settings_unavailable', 'Could not load outbound network settings');
  }
  const egress = options.egress ??
    ((options.allowPrivate ?? saved.allowPrivate ?? allowPrivateByEnv(env)) ? 'private' : 'public');
  const allowEntries = options.allowedHosts ?? allowedHosts(env, saved.allowedHosts);
  const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const trustedHost = isHostAllowed(host, port, allowEntries);
  if (metadataHosts.includes(host) || (isIP(host) !== 0 && addressBlocked(host, 'any'))) {
    throw new SafeFetchError('blocked_address', `Refusing to fetch ${host}: resolves to a private or reserved address`);
  }

  let records: { address: string; family: number }[];
  try {
    records = await (options.resolve ?? defaultResolve)(host);
  } catch {
    throw new SafeFetchError('dns_failed', `Could not resolve ${host}`);
  }
  if (records.length === 0) throw new SafeFetchError('dns_failed', `Could not resolve ${host}`);
  const effectiveEgress = trustedHost ? 'any' : egress;
  const allowLoopback = options.allowLoopback ?? (effectiveEgress !== 'public');
  if (records.some((record) => addressBlocked(record.address, effectiveEgress, allowLoopback))) {
    throw new SafeFetchError('blocked_address', `Refusing to fetch ${host}: resolves to a private or reserved address`);
  }
  return records.map((record) => ({ url, address: record.address, family: record.family }));
}

/** Resolves a URL and validates every address; returns the pinned target. */
export async function resolveTarget(url: URL, options: SafeFetchOptions = {}): Promise<ResolvedTarget> {
  const targets = await resolveTargets(url, options);
  return targets[0]!;
}

export const CROSS_ORIGIN_ALLOWED_HEADERS: readonly string[] = Object.freeze([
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

const CROSS_ORIGIN_ALLOWED_HEADER_SET = new Set(CROSS_ORIGIN_ALLOWED_HEADERS);

function filterCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (CROSS_ORIGIN_ALLOWED_HEADER_SET.has(name.toLowerCase())) {
      result[name] = value;
    }
  }
  return result;
}

interface RawResponse {
  status: number;
  headers: Headers;
  location?: string;
  body: Buffer;
}

function abortReason(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new SafeFetchError('aborted', 'Request was aborted');
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

const RETRYABLE_CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EHOSTDOWN',
  'EADDRNOTAVAIL',
  'ETIMEDOUT',
]);

function isRetryableConnectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && RETRYABLE_CONNECT_ERROR_CODES.has(code);
}

function requestOnce(
  target: ResolvedTarget,
  method: string,
  headers: Record<string, string>,
  body: string | Uint8Array | undefined,
  maxBytes: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onResponseChunk?: SafeFetchOptions['onResponseChunk'],
  onRequestSent?: () => void,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }

    const transport = target.url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const request = transport.request(
      {
        protocol: target.url.protocol,
        hostname: target.url.hostname,
        port: target.url.port || undefined,
        path: `${target.url.pathname}${target.url.search}`,
        method,
        headers,
        agent: false,
        servername: target.url.protocol === 'https:' ? target.url.hostname : undefined,
        lookup: createPinnedLookup(target),
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const responseHeaders = new Headers();
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          responseHeaders.append(response.rawHeaders[index]!, response.rawHeaders[index + 1]!);
        }
        if (REDIRECT_STATUSES.has(status)) {
          response.resume();
          finish(() =>
            resolve({
              status,
              headers: responseHeaders,
              location: response.headers.location,
              body: Buffer.alloc(0),
            }),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > maxBytes) {
            response.destroy(new SafeFetchError('body_too_large', `Response exceeded ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
          try {
            if (onResponseChunk?.(chunk, responseHeaders, status)) {
              finish(() => resolve({ status, headers: responseHeaders, body: Buffer.concat(chunks) }));
              response.destroy();
            }
          } catch (error) {
            finish(() => reject(error));
            response.destroy();
          }
        });
        response.on('error', (err) => finish(() => reject(err)));
        response.on('end', () =>
          finish(() => resolve({ status, headers: responseHeaders, body: Buffer.concat(chunks) })),
        );
      },
    );

    const onAbort = () => {
      const reason = abortReason(signal);
      request.destroy(reason);
      finish(() => reject(reason));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    request.on('socket', (socket) => {
      socket.once(target.url.protocol === 'https:' ? 'secureConnect' : 'connect', () => onRequestSent?.());
    });
    request.on('error', (err) => finish(() => reject(err)));
    request.setTimeout(timeoutMs, () => {
      request.destroy(new SafeFetchError('timeout', `Request timed out after ${timeoutMs}ms`));
    });
    if (body !== undefined) request.write(body);
    request.end();
  });
}

/** Shares the remaining time before `deadline` across `remaining` targets, leaving the last target unbounded. */
export function remainingTargetTimeout(deadline: number, remaining: number): number | undefined {
  return remaining > 1 ? Math.max(1, deadline - Date.now()) / remaining : undefined;
}

export async function requestAcrossTargets<T>(
  targets: readonly ResolvedTarget[],
  signal: AbortSignal,
  connectTimeout: (index: number) => number | undefined,
  attempt: (target: ResolvedTarget, signal: AbortSignal, connected: () => void) => Promise<T>,
): Promise<T> {
  for (let index = 0; index < targets.length; index += 1) {
    if (signal.aborted) {
      throw abortReason(signal);
    }
    let requestSent = false;
    const left = targets.length - index;
    const silent = new AbortController();
    const timeoutMs = connectTimeout(index);
    const connectTimer = timeoutMs !== undefined
      ? setTimeout(() => {
          if (!requestSent) silent.abort(new SafeFetchError('timeout', 'Connection timed out'));
        }, timeoutMs)
      : undefined;
    connectTimer?.unref();
    try {
      return await attempt(
        targets[index]!,
        AbortSignal.any([signal, silent.signal]),
        () => {
          requestSent = true;
          clearTimeout(connectTimer);
        },
      );
    } catch (error) {
      const canRetry =
        !requestSent &&
        left > 1 &&
        !signal.aborted &&
        (silent.signal.aborted || isRetryableConnectError(error));
      if (!canRetry) {
        throw error;
      }
    } finally {
      clearTimeout(connectTimer);
    }
  }
  throw new SafeFetchError('dns_failed', 'No resolved addresses available');
}

/**
 * Fetches a user-supplied URL with SSRF protections.
 *
 * The returned `Response` body is already fully buffered and capped, so
 * `.text()` / `.json()` are safe to call.
 */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const deadlineController = new AbortController();
  const timer = setTimeout(
    () => deadlineController.abort(new SafeFetchError('timeout', `Request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  timer.unref?.();
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadlineController.signal])
    : deadlineController.signal;

  try {
    let url = assertPublicUrl(rawUrl, { allowedPorts: options.allowedPorts });
    let method = (options.method ?? 'GET').toUpperCase();
    let body = options.body;
    let crossOrigin = false;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (signal.aborted) {
        throw abortReason(signal);
      }
      const targets = await raceWithSignal(resolveTargets(url, options), signal);
      if (signal.aborted) {
        throw abortReason(signal);
      }
      const sourceHeaders = options.headers ?? {};
      const hopHeaders = crossOrigin ? filterCrossOriginHeaders(sourceHeaders) : { ...sourceHeaders };
      const response = await requestAcrossTargets(
        targets,
        signal,
        (index) => remainingTargetTimeout(deadline, targets.length - index),
        (target, attemptSignal, connected) => requestOnce(
          target, method, hopHeaders, body, maxBytes, Math.max(1, deadline - Date.now()),
          attemptSignal, options.onResponseChunk, connected,
        ),
      );
      if (!REDIRECT_STATUSES.has(response.status)) {
        const nullBody = response.status === 204 || response.status === 205 || response.status === 304 || method === 'HEAD';
        return new Response(nullBody ? null : new Uint8Array(response.body), {
          status: response.status,
          headers: response.headers,
        });
      }
      const location = response.location;
      if (!location) {
        throw new SafeFetchError('invalid_redirect', 'Redirect response is missing Location');
      }
      const next = assertPublicUrl(new URL(location, url).toString(), { allowedPorts: options.allowedPorts });
      assertRedirectAllowed(url, next);
      if (next.origin !== url.origin) crossOrigin = true;
      if (response.status === 303 || (response.status !== 307 && response.status !== 308 && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      url = next;
    }
    throw new SafeFetchError('too_many_redirects', `Exceeded ${maxRedirects} redirects`);
  } finally {
    clearTimeout(timer);
  }
}

/** Stable non-reversible id for a host, for logs. */
export function hostHash(host: string): string {
  return createHash('sha256').update(host.toLowerCase()).digest('hex').slice(0, 16);
}