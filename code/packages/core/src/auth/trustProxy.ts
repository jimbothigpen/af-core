/**
 * Shared `TRUST_PROXY` parsing and IP/header helpers for `@agent-fabric/core/auth`.
 */

import { BlockList, isIP } from 'node:net';
import { getEnvOrFile } from '../config/env.js';

export type TrustProxyConfig =
  | { kind: 'hops'; hops: number }
  | { kind: 'list'; blockList: BlockList };

export type HeaderSource =
  | Request
  | Headers
  | { headers: Headers | Record<string, string | string[] | undefined> };

export function readHeaderValue(input: HeaderSource, name: string): string | null {
  const headers = input instanceof Headers ? input : input.headers;
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (Array.isArray(value)) return value.join(', ');
    return value ?? null;
  }
  return null;
}

export function parseTrustProxyString(raw: string): TrustProxyConfig {
  const trimmed = raw.trim();
  if (trimmed === '') return { kind: 'hops', hops: 0 };
  if (/^\d+$/.test(trimmed)) {
    const hops = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(hops)) {
      throw new Error(`Invalid TRUST_PROXY entry: "${trimmed}"`);
    }
    return { kind: 'hops', hops };
  }

  const blockList = new BlockList();
  for (const part of trimmed.split(',')) {
    const entry = part.trim();
    if (entry === '') {
      throw new Error(`Invalid TRUST_PROXY entry: "${entry}"`);
    }
    const slashIdx = entry.indexOf('/');
    if (slashIdx !== -1) {
      if (entry.indexOf('/', slashIdx + 1) !== -1) {
        throw new Error(`Invalid TRUST_PROXY entry: "${entry}"`);
      }
      const addr = entry.slice(0, slashIdx).trim();
      const prefixStr = entry.slice(slashIdx + 1).trim();
      const family = isIP(addr);
      if (family === 0 || !/^\d+$/.test(prefixStr)) {
        throw new Error(`Invalid TRUST_PROXY entry: "${entry}"`);
      }
      const prefix = Number.parseInt(prefixStr, 10);
      const maxPrefix = family === 4 ? 32 : 128;
      if (prefix < 0 || prefix > maxPrefix) {
        throw new Error(`Invalid TRUST_PROXY entry: "${entry}"`);
      }
      blockList.addSubnet(addr, prefix, family === 4 ? 'ipv4' : 'ipv6');
    } else {
      const family = isIP(entry);
      if (family === 0) {
        throw new Error(`Invalid TRUST_PROXY entry: "${entry}"`);
      }
      blockList.addAddress(entry, family === 4 ? 'ipv4' : 'ipv6');
    }
  }
  return { kind: 'list', blockList };
}

export function resolveTrustProxy(
  value: number | boolean | string | undefined,
  env: NodeJS.ProcessEnv,
): TrustProxyConfig {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return { kind: 'hops', hops: Math.max(0, Math.trunc(value)) };
  }
  if (value === true) return { kind: 'hops', hops: 1 };
  if (value === false) return { kind: 'hops', hops: 0 };
  if (typeof value === 'string') return parseTrustProxyString(value);
  const raw = getEnvOrFile('TRUST_PROXY', env);
  if (raw === undefined) return { kind: 'hops', hops: 0 };
  return parseTrustProxyString(raw);
}

/** Validates `TRUST_PROXY` env configuration (throws on invalid entries). */
export function assertTrustProxy(env: NodeJS.ProcessEnv = process.env): void {
  resolveTrustProxy(undefined, env);
}

export function normalizeIpEntry(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    const host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest !== '' && !/^:\d+$/.test(rest)) return null;
    return isIP(host) !== 0 ? host : null;
  }
  if (isIP(trimmed) !== 0) return trimmed;
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > 0 && /^\d+$/.test(trimmed.slice(colonIdx + 1))) {
    const host = trimmed.slice(0, colonIdx);
    if (isIP(host) === 4) return host;
  }
  return null;
}

export function isTrustedAddress(blockList: BlockList, candidate: string): boolean {
  const family = isIP(candidate);
  if (family === 0) return false;
  if (blockList.check(candidate, family === 4 ? 'ipv4' : 'ipv6')) return true;
  if (family === 6 && candidate.toLowerCase().startsWith('::ffff:')) {
    const v4 = candidate.slice(7);
    if (isIP(v4) === 4) {
      return blockList.check(v4, 'ipv4');
    }
  }
  return false;
}

export function isTrustedProxyRequest(
  trustProxy: TrustProxyConfig,
  socketAddress?: string | null,
): boolean {
  if (trustProxy.kind === 'hops') {
    return trustProxy.hops >= 1;
  }
  const socket = socketAddress ? normalizeIpEntry(socketAddress) : null;
  if (!socket) return false;
  return isTrustedAddress(trustProxy.blockList, socket);
}
