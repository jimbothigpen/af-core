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
  /** Document description. */
  description?: string;
}

export interface ServiceMetadataIconDescriptor {
  url: string;
  type?: string;
  sizes?: string;
}

export interface ServiceTitleTemplate {
  default: string;
  template: string;
}

export interface ServiceMetadata {
  title: ServiceTitleTemplate;
  description?: string;
  icons: {
    icon: ServiceMetadataIconDescriptor[];
  };
  manifest: string;
}

export interface PageMetadataOptions {
  /** Document description. */
  description?: string;
}

export interface PageMetadata {
  title: string;
  description?: string;
}

export interface RootPageMetadataOptions extends PageMetadataOptions {
  /** Service slug (e.g. `'af-wiki'`). Set only on the root `page.tsx`. */
  service: string;
}

export interface RootPageMetadata {
  title: { absolute: string };
  description?: string;
}

export interface ServiceViewport {
  themeColor: string;
}

/**
 * Formats a canonical page `<title>` for an Agent Fabric service:
 * `<service>` on the start page and `<Page> - <service>` on sub-pages.
 */
export function formatPageTitle(slug: string, pageName?: string): string {
  const service = slug.trim();
  const page = pageName?.trim();
  return page ? `${page} - ${service}` : service;
}

/**
 * Next.js-compatible `Metadata` object for an Agent Fabric service.
 *
 * Sets `title` to `{ default: slug, template: '%s - <slug>' }` so the start
 * page renders `<service>` and sub-pages using {@link pageMetadata} render
 * `<Page> - <service>` with no custom taglines.
 */
export function serviceMetadata(
  slug: string,
  options: ServiceMetadataOptions = {},
): ServiceMetadata {
  const service = slug.trim();
  return {
    title: {
      default: service,
      template: `%s - ${service}`,
    },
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
 * Next.js-compatible `Metadata` object for a service page.
 *
 * On a sub-page pass only the page name (e.g. `'Settings'`, `'Sign In'`,
 * `'Error'`). Combined with the root layout's {@link serviceMetadata}
 * template, this renders `<Page> - <service>`.
 *
 * Next.js does not apply a layout's `title.template` to the `page.tsx` in the
 * same segment, so on the root `page.tsx` also pass the service slug:
 * `pageMetadata('Wiki', { service: 'af-wiki' })` renders `Wiki - af-wiki`.
 */
export function pageMetadata(
  pageName: string,
  options: RootPageMetadataOptions,
): RootPageMetadata;
export function pageMetadata(pageName: string, options?: PageMetadataOptions): PageMetadata;
export function pageMetadata(
  pageName: string,
  options: PageMetadataOptions & { service?: string } = {},
): PageMetadata | RootPageMetadata {
  const trimmed = pageName.trim();
  if (!trimmed) {
    throw new Error('pageMetadata requires a non-empty pageName');
  }
  const description =
    options.description !== undefined ? { description: options.description } : {};
  if (options.service === undefined) {
    return { title: trimmed, ...description };
  }
  const service = options.service.trim();
  if (!service) {
    throw new Error('pageMetadata requires a non-empty service when one is given');
  }
  return { title: { absolute: formatPageTitle(service, trimmed) }, ...description };
}

/**
 * Next.js-compatible `Viewport` object for an Agent Fabric service.
 */
export function serviceViewport(): ServiceViewport {
  return {
    themeColor: iconPalette.badge,
  };
}
