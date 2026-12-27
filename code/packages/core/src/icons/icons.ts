/**
 * Unified suite favicon & app-icon system (docs/ARCHITECTURE.md §2.8).
 *
 * Every `af-*` service shares a 32x32 rounded-square dark badge with a
 * service-specific geometric glyph in the `sky` accent. This module renders the
 * canonical SVG; {@link ./png.js} rasterizes the same badge to PNG for
 * `favicon.ico` / manifest icons.
 */

import { iconPalette } from '../tailwind/tokens.js';

/** Services in the Agent Fabric suite. */
export const SUITE_SERVICES = [
  'af-rsch',
  'af-wiki',
  'af-mmry',
  'af-task',
  'af-msgs',
  'af-fntn',
  'af-schd',
  'af-construction-crew',
  'af-keys',
  'af-agnt',
  'af-orch',
  'af-gtwy',
  'af-engn',
] as const;

export type SuiteService = (typeof SUITE_SERVICES)[number];

/** Simple geometric glyphs (24x24 coordinate space) per service. */
export const SERVICE_GLYPHS: Record<SuiteService, string> = {
  'af-rsch': '<circle cx="10" cy="10" r="5.5"/><line x1="14" y1="14" x2="20" y2="20"/>',
  'af-wiki': '<path d="M4 5h6.5v14H4zM13.5 5H20v14h-6.5z"/>',
  'af-mmry': '<path d="M12 3l8 4.5-8 4.5-8-4.5z"/><path d="M4 12.5l8 4.5 8-4.5"/>',
  'af-task': '<line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="14" y2="18"/>',
  'af-msgs': '<path d="M4 5h16v10H8l-4 4z"/>',
  'af-fntn': '<path d="M12 3c3 4 5 6 5 9a5 5 0 01-10 0c0-3 2-5 5-9z"/>',
  'af-schd': '<rect x="4" y="6" width="16" height="14" rx="2"/><line x1="4" y1="10" x2="20" y2="10"/><line x1="8" y1="3" x2="8" y2="6"/><line x1="16" y1="3" x2="16" y2="6"/>',
  'af-construction-crew': '<path d="M4 20l7-7"/><path d="M11 13l5-5 3 3-5 5z"/><circle cx="17" cy="7" r="3"/>',
  'af-keys': '<circle cx="9" cy="9" r="4"/><line x1="12" y1="12" x2="20" y2="20"/><line x1="17" y1="17" x2="19" y2="15"/>',
  'af-agnt': '<circle cx="12" cy="8" r="4"/><path d="M5 20a7 7 0 0114 0"/>',
  'af-orch': '<circle cx="12" cy="12" r="2.5"/><circle cx="12" cy="4.5" r="1.8"/><circle cx="12" cy="19.5" r="1.8"/><circle cx="4.5" cy="12" r="1.8"/><circle cx="19.5" cy="12" r="1.8"/><line x1="12" y1="6.3" x2="12" y2="9.5"/><line x1="12" y1="14.5" x2="12" y2="17.7"/><line x1="6.3" y1="12" x2="9.5" y2="12"/><line x1="14.5" y1="12" x2="17.7" y2="12"/>',
  'af-gtwy': '<path d="M13 4h6v16h-6"/><line x1="4" y1="12" x2="15" y2="12"/><path d="M11 8l4 4-4 4"/>',
  'af-engn': '<circle cx="12" cy="12" r="2.5"/><circle cx="12" cy="12" r="5.5"/><line x1="12" y1="3.8" x2="12" y2="6.5"/><line x1="12" y1="17.5" x2="12" y2="20.2"/><line x1="3.8" y1="12" x2="6.5" y2="12"/><line x1="17.5" y1="12" x2="20.2" y2="12"/><line x1="6.2" y1="6.2" x2="8.1" y2="8.1"/><line x1="17.8" y1="6.2" x2="15.9" y2="8.1"/><line x1="6.2" y1="17.8" x2="8.1" y2="15.9"/><line x1="17.8" y1="17.8" x2="15.9" y2="15.9"/>',
};

/** Fallback glyph for unknown services. */
export const DEFAULT_GLYPH = '<path d="M12 3l7 4v10l-7 4-7-4V7z"/>';

export interface FaviconOptions {
  /** Pixel size of the square icon. Defaults to `32`. */
  size?: number;
  /** Badge background colour. */
  background?: string;
  /** Badge border colour. */
  border?: string;
  /** Glyph stroke colour. */
  color?: string;
}

/** Renders the canonical suite icon for `service` as an SVG string. */
export function createIconSvg(service: string, options: FaviconOptions = {}): string {
  const size = options.size ?? 32;
  const background = options.background ?? iconPalette.badge;
  const border = options.border ?? iconPalette.border;
  const color = options.color ?? iconPalette.accent;
  const glyph = SERVICE_GLYPHS[service as SuiteService] ?? DEFAULT_GLYPH;
  const radius = Math.round(size * 0.22);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 32 32">`,
    `<rect x="1" y="1" width="30" height="30" rx="${radius}" fill="${background}" stroke="${border}" stroke-width="1.5"/>`,
    `<g transform="translate(4 4)" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${glyph}</g>`,
    '</svg>',
  ].join('');
}

/** Web app manifest object for a service. */
export function createManifest(
  service: string,
  options: { name?: string; shortName?: string; startUrl?: string } = {},
): Record<string, unknown> {
  return {
    name: options.name ?? service,
    short_name: options.shortName ?? service,
    start_url: options.startUrl ?? '/',
    display: 'standalone',
    background_color: iconPalette.badge,
    theme_color: iconPalette.accent,
    icons: [
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    ],
  };
}