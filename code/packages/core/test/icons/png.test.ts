import { describe, expect, it } from 'vitest';
import { inflateSync } from 'node:zlib';
import { ICON_PNG_SIZES, createIconPng, createIconPngSet } from '../../src/icons/png.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readChunks(buffer: Buffer): Array<{ type: string; data: Buffer }> {
  const chunks: Array<{ type: string; data: Buffer }> = [];
  let offset = 8;
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    chunks.push({ type, data: Buffer.from(data) });
    offset += 12 + length;
  }
  return chunks;
}

describe('@agent-fabric/core/ui PNG icons', () => {
  it('emits a valid PNG signature, IHDR and IEND', () => {
    const png = createIconPng(32);
    expect(png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    const chunks = readChunks(png);
    expect(chunks[0]!.type).toBe('IHDR');
    expect(chunks.at(-1)!.type).toBe('IEND');
    const ihdr = chunks[0]!.data;
    expect(ihdr.readUInt32BE(0)).toBe(32);
    expect(ihdr.readUInt32BE(4)).toBe(32);
    expect(ihdr[8]).toBe(8); // bit depth
    expect(ihdr[9]).toBe(6); // RGBA
  });

  it('encodes an RGBA image that inflates to the expected scanline size', () => {
    const size = 16;
    const png = createIconPng(size);
    const idat = readChunks(png).find((chunk) => chunk.type === 'IDAT')!;
    const raw = inflateSync(idat.data);
    expect(raw.length).toBe(size * (size * 4 + 1));
    // First filter byte is 0 (none).
    expect(raw[0]).toBe(0);
  });

  it('accepts a custom accent colour', () => {
    const png = createIconPng(8, '#ff0000');
    expect(png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  });

  it('rejects invalid sizes', () => {
    expect(() => createIconPng(0)).toThrow(RangeError);
    expect(() => createIconPng(-5)).toThrow(RangeError);
    expect(() => createIconPng(1.5)).toThrow(RangeError);
  });

  it('produces the standard manifest icon set', () => {
    const set = createIconPngSet();
    expect(Object.keys(set).sort()).toEqual(ICON_PNG_SIZES.map((size) => `icon-${size}.png`).sort());
    for (const buf of Object.values(set)) expect(buf.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  });
});