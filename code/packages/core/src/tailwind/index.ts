/**
 * `@agent-fabric/core/tailwind` — design tokens + shared Tailwind preset
 * (docs/ARCHITECTURE.md §2.8).
 */

export {
  accentColors,
  afColors,
  darkColors,
  fontFamily,
  iconPalette,
  lightColors,
  statusColors,
} from './tokens.js';
export type { StatusKind } from './tokens.js';

export { afPreset, afTheme, serviceTailwindConfig } from './preset.js';
export type {
  AfTailwindTheme,
  ServiceTailwindConfig,
  ServiceTailwindConfigOptions,
} from './preset.js';
