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
