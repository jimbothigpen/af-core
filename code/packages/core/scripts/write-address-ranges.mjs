#!/usr/bin/env node
/**
 * Writes `dist/net/blocked-address-ranges.json` from the built
 * `blockedAddressRanges` export in `dist/net/index.js`, backing the
 * `@agent-fabric/core/net/blocked-address-ranges.json` export.
 * Runs as part of `npm run build`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blockedAddressRanges } from '../dist/net/index.js';

const REASONS = Object.freeze({
  '0.0.0.0/8': 'This network (RFC 1122)',
  '10.0.0.0/8': 'Private-use (RFC 1918)', // af-verify-scrub-ignore: deliberate SSRF security blocklist
  '100.64.0.0/10': 'Shared address space / CGNAT (RFC 6598)', // af-verify-scrub-ignore: deliberate SSRF security blocklist
  '127.0.0.0/8': 'Loopback (RFC 1122)',
  '169.254.0.0/16': 'Link-local and cloud metadata (RFC 3927)',
  '172.16.0.0/12': 'Private-use (RFC 1918)', // af-verify-scrub-ignore: deliberate SSRF security blocklist
  '192.0.0.0/24': 'IETF protocol assignments (RFC 6890)',
  '192.0.2.0/24': 'Documentation TEST-NET-1 (RFC 5737)',
  '192.88.99.0/24': '6to4 relay anycast (RFC 7526)',
  '192.168.0.0/16': 'Private-use (RFC 1918)', // af-verify-scrub-ignore: deliberate SSRF security blocklist
  '198.18.0.0/15': 'Benchmarking (RFC 2544)',
  '198.51.100.0/24': 'Documentation TEST-NET-2 (RFC 5737)',
  '203.0.113.0/24': 'Documentation TEST-NET-3 (RFC 5737)',
  '224.0.0.0/4': 'Multicast (RFC 5771)',
  '240.0.0.0/4': 'Reserved for future use (RFC 1112)',
  '::/128': 'Unspecified address (RFC 4291)',
  '::1/128': 'Loopback (RFC 4291)',
  'fc00::/7': 'Unique local address (RFC 4193)',
  'fe80::/10': 'Link-local unicast (RFC 4291)',
  'fec0::/10': 'Deprecated site-local (RFC 3879)',
  'ff00::/8': 'Multicast (RFC 4291)',
  '2001:db8::/32': 'Documentation (RFC 3849)',
  '100::/64': 'Discard-only (RFC 6666)',
  '64:ff9b:1::/48': 'NAT64 local-use (RFC 8215)',
  '::ffff:0:0/96': 'IPv4-mapped IPv6 (RFC 4291)',
  '2001::/32': 'Teredo tunneling (RFC 4380)',
});

const packageJsonPath = fileURLToPath(new URL('../package.json', import.meta.url));
const target = fileURLToPath(new URL('../dist/net/blocked-address-ranges.json', import.meta.url));

const { version } = JSON.parse(readFileSync(packageJsonPath, 'utf8'));

const ipv4 = [];
const ipv6 = [];
const seen = new Set();

for (const cidr of blockedAddressRanges) {
  const reason = REASONS[cidr];
  if (!reason) {
    throw new Error(`write-address-ranges: missing reason for blockedAddressRanges entry "${cidr}"`);
  }
  seen.add(cidr);
  const entry = { cidr, reason };
  if (cidr.includes(':')) {
    ipv6.push(entry);
  } else {
    ipv4.push(entry);
  }
}

for (const cidr of Object.keys(REASONS)) {
  if (!seen.has(cidr)) {
    throw new Error(`write-address-ranges: stale reason entry "${cidr}" not in blockedAddressRanges`);
  }
}

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify({ version, ipv4, ipv6 }, null, 2)}\n`);
process.stdout.write(`af: dist/net/blocked-address-ranges.json written (${ipv4.length} IPv4, ${ipv6.length} IPv6)\n`);
