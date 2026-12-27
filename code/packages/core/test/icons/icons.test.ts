import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GLYPH,
  SERVICE_GLYPHS,
  SUITE_SERVICES,
  createIconSvg,
  createManifest,
} from '../../src/icons/icons.js';
import { serviceMetadata, serviceViewport } from '../../src/icons/index.js';

describe('@agent-fabric/core/ui icon system', () => {
  it('covers every suite service with a glyph', () => {
    for (const service of SUITE_SERVICES) {
      expect(SERVICE_GLYPHS[service]).toBeTruthy();
    }
  });

  it('includes af-agnt, af-orch, af-gtwy, and af-engn with distinct service glyphs', () => {
    const requiredServices = ['af-agnt', 'af-orch', 'af-gtwy', 'af-engn'] as const;
    for (const service of requiredServices) {
      expect(SUITE_SERVICES).toContain(service);
      const glyph = SERVICE_GLYPHS[service];
      expect(glyph).toBeTruthy();
      expect(glyph).not.toBe(DEFAULT_GLYPH);
      const svg = createIconSvg(service);
      expect(svg.startsWith('<svg')).toBe(true);
      expect(svg).toContain('viewBox="0 0 32 32"');
      expect(svg).toContain(glyph);
      expect(svg).toContain('#0a0a0a');
      expect(svg).toContain('#38bdf8');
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

  it('produces Next.js-compatible serviceMetadata with icon and manifest', () => {
    const meta = serviceMetadata('af-agnt');
    expect(meta.title).toBe('af-agnt');
    expect(meta.manifest).toBe('/manifest.json');
    expect(meta.icons.icon).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ url: '/icon.svg' }),
        expect.objectContaining({ url: '/icons/icon-192.png' }),
      ]),
    );

    const custom = serviceMetadata('af-agnt', {
      title: 'Agent Runtime',
      description: 'Managed agent runtime',
    });
    expect(custom.title).toBe('Agent Runtime');
    expect(custom.description).toBe('Managed agent runtime');
    expect(custom.manifest).toBe('/manifest.json');
  });

  it('produces Next.js-compatible serviceViewport with suite theme colour', () => {
    const viewport = serviceViewport();
    expect(viewport.themeColor).toBe('#0a0a0a');
  });
});
