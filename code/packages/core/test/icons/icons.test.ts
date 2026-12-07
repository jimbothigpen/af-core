import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GLYPH,
  SERVICE_GLYPHS,
  SUITE_SERVICES,
  createIconSvg,
  createManifest,
} from '../../src/icons/icons.js';

describe('@agent-fabric/core/ui icon system', () => {
  it('covers every suite service with a glyph', () => {
    for (const service of SUITE_SERVICES) {
      expect(SERVICE_GLYPHS[service]).toBeTruthy();
    }
  });

  it('renders an SVG badge with the service glyph and default palette', () => {
    const svg = createIconSvg('af-rsch');
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('viewBox="0 0 32 32"');
    expect(svg).toContain(SERVICE_GLYPHS['af-rsch']);
    expect(svg).toContain('#0a0a0a'); // badge
    expect(svg).toContain('#38bdf8'); // accent
  });

  it('honours size and colour overrides', () => {
    const svg = createIconSvg('af-keys', { size: 64, background: '#123456', color: '#abcdef' });
    expect(svg).toContain('width="64"');
    expect(svg).toContain('height="64"');
    expect(svg).toContain('#123456');
    expect(svg).toContain('#abcdef');
  });

  it('falls back to the default glyph for unknown services', () => {
    const svg = createIconSvg('af-unknown');
    expect(svg).toContain(DEFAULT_GLYPH);
  });

  it('produces a web app manifest', () => {
    const manifest = createManifest('af-wiki', { name: 'Wiki', startUrl: '/wiki' });
    expect(manifest.name).toBe('Wiki');
    expect(manifest.short_name).toBe('af-wiki');
    expect(manifest.start_url).toBe('/wiki');
    expect(manifest.display).toBe('standalone');
    const icons = manifest.icons as Array<{ src: string; sizes: string }>;
    expect(icons.map((icon) => icon.sizes)).toContain('192x192');
    expect(icons.map((icon) => icon.sizes)).toContain('512x512');
  });
});
