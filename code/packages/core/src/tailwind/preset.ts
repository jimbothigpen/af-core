/**
 * Shared Tailwind preset for the Agent Fabric suite (docs/ARCHITECTURE.md §2.8).
 *
 * Services spread `afPreset` into their `tailwind.config` (Tailwind v3) or load
 * it through `@config` (Tailwind v4). It is a plain object so `@agent-fabric/core` does
 * not need to depend on `tailwindcss` itself.
 */

import {
  accentColors,
  darkColors,
  fontFamily,
  lightColors,
  statusColors,
} from './tokens.js';

/** A minimal Tailwind theme extension shape. */
export interface AfTailwindTheme {
  colors: Record<string, unknown>;
  fontFamily: Record<string, string[]>;
  borderRadius: Record<string, string>;
}

/** The theme extension contributed by `@agent-fabric/core/tailwind`. */
export const afTheme: AfTailwindTheme = {
  colors: {
    'af-light': lightColors,
    'af-dark': darkColors,
    'af-accent': accentColors,
    'af-status': statusColors,
  },
  fontFamily: {
    sans: [...fontFamily.sans],
    mono: [...fontFamily.mono],
  },
  borderRadius: {
    af: '0.75rem',
  },
};

/** The suite Tailwind preset (`{ theme: { extend: afTheme } }`). */
export const afPreset = {
  theme: {
    extend: afTheme,
  },
} as const;
