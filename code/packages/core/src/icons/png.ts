/**
 * PNG raster fallback for the suite icon system (docs/ARCHITECTURE.md §2.8).
 *
 * `favicon.ico` and manifest PNGs cannot use SVG, so {@link createIconPng}
 * rasterizes the same rounded-square badge with a service-agnostic accent
 * diamond. It is a dependency-free encoder (Node `zlib`) so `@agent-fabric/core` needs no
 * image library. Use {@link createIconSvg} when SVG is supported.
 */

import { deflateSync } from 'node:zlib';
import { iconPalette } from '../tailwind/tokens.js';

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

function insideRoundedRect(x: number, y: number, size: number, radius: number): boolean {
  const lo = 1;
  const hi = size - 1;
  if (x < lo || y < lo || x >= hi || y >= hi) return false;
  const cx = Math.min(Math.max(x, lo + radius), hi - radius);
  const cy = Math.min(Math.max(y, lo + radius), hi - radius);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function insideDiamond(x: number, y: number, size: number): boolean {
  const c = size / 2;
  const r = size * 0.24;
  return Math.abs(x - c) + Math.abs(y - c) <= r;
}

/** Rasterizes the suite badge to PNG bytes at `size`×`size`. */
export function createIconPng(size = 192, accent: string = iconPalette.accent): Buffer {
  if (!Number.isInteger(size) || size <= 0) {
    throw new RangeError(`PNG size must be a positive integer, received ${size}`);
  }
  const [br, bg, bb] = hexToRgb(iconPalette.badge);
  const [ar, ag, ab] = hexToRgb(accent);
  const radius = Math.round(size * 0.22);

  const pixels: Rgba[] = [];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!insideRoundedRect(x + 0.5, y + 0.5, size, radius)) {
        pixels.push({ r: 0, g: 0, b: 0, a: 0 });
      } else if (insideDiamond(x + 0.5, y + 0.5, size)) {
        pixels.push({ r: ar, g: ag, b: ab, a: 255 });
      } else {
        pixels.push({ r: br, g: bg, b: bb, a: 255 });
      }
    }
  }

  const raw = Buffer.alloc(size * (size * 4 + 1));
  let offset = 0;
  for (let y = 0; y < size; y += 1) {
    raw[offset++] = 0; // filter: none
    for (let x = 0; x < size; x += 1) {
      const px = pixels[y * size + x]!;
      raw[offset++] = px.r;
      raw[offset++] = px.g;
      raw[offset++] = px.b;
      raw[offset++] = px.a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The standard PNG icon sizes emitted for a service. */
export const ICON_PNG_SIZES = [192, 512] as const;

/** Returns the standard manifest PNG icon set keyed by filename. */
export function createIconPngSet(): Record<string, Buffer> {
  const set: Record<string, Buffer> = {};
  for (const size of ICON_PNG_SIZES) set[`icon-${size}.png`] = createIconPng(size);
  return set;
}
