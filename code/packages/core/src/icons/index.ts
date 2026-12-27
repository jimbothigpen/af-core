/**
 * `@agent-fabric/core/icons` — unified suite favicon & app-icon generators
 * (docs/ARCHITECTURE.md §2.8).
 *
 * This is a **server/build-time** subpath: {@link createIconPng} uses Node's
 * `zlib`, so it must not be imported into a client bundle. Client components
 * should use the isomorphic SVG helpers re-exported from `@agent-fabric/core/ui`.
 */

export {
  DEFAULT_GLYPH,
  SERVICE_GLYPHS,
  SUITE_SERVICES,
  createIconSvg,
  createManifest,
} from './icons.js';
export type { FaviconOptions, SuiteService } from './icons.js';

export { ICON_PNG_SIZES, createIconPng, createIconPngSet } from './png.js';

export {
  DEFAULT_NAV_ICON,
  NAV_ICON_NAMES,
  createNavIconSvg,
  getNavIconBody,
  navIcons,
} from './navIcons.js';
export type { NavIconName } from './navIcons.js';

import { iconPalette } from '../tailwind/tokens.js';

export interface ServiceMetadataOptions {
  /** Document title. Defaults to `slug`. */
  title?: string;
  /** Document description. */
  description?: string;
}

export interface ServiceMetadataIconDescriptor {
  url: string;
  type?: string;
  sizes?: string;
}

export interface ServiceMetadata {
  title: string;
  description?: string;
  icons: {
    icon: ServiceMetadataIconDescriptor[];
  };
  manifest: string;
}

export interface ServiceViewport {
  themeColor: string;
}

/**
 * Next.js-compatible `Metadata` object for an Agent Fabric service.
 */
export function serviceMetadata(
  slug: string,
  options: ServiceMetadataOptions = {},
): ServiceMetadata {
  return {
    title: options.title ?? slug,
    ...(options.description !== undefined ? { description: options.description } : {}),
    icons: {
      icon: [
        { url: '/icon.svg', type: 'image/svg+xml' },
        { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      ],
    },
    manifest: '/manifest.json',
  };
}

/**
 * Next.js-compatible `Viewport` object for an Agent Fabric service.
 */
export function serviceViewport(): ServiceViewport {
  return {
    themeColor: iconPalette.badge,
  };
}
