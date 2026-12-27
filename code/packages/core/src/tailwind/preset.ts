/**
 * Shared Tailwind preset and configuration helper for the Agent Fabric suite
 * (docs/ARCHITECTURE.md §2.8).
 *
 * Services call `serviceTailwindConfig()` in their `tailwind.config` or spread
 * `afPreset` directly (Tailwind v3 / `@config` in Tailwind v4). Plain objects
 * are used so `@agent-fabric/core` does not need to depend on `tailwindcss`.
 */

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
    light: lightColors,
    dark: darkColors,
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

export interface ServiceTailwindConfigOptions {
  /** Additional content globs appended alongside the default service and core UI/Next globs. */
  content?: readonly string[];
}

export interface ServiceTailwindConfig {
  content: string[];
  darkMode: ['class', '[data-theme="dark"]'];
  presets: [typeof afPreset];
  plugins: unknown[];
}

function resolveCurrentDir(): string {
  if (typeof __dirname !== 'undefined') return __dirname;
  return dirname(fileURLToPath(import.meta.url));
}

function loadTypographyPlugin(currentDir: string): unknown | undefined {
  try {
    const req = typeof require === 'function' ? require : createRequire(import.meta.url);
    const resolved = req.resolve('@tailwindcss/typography', {
      paths: [process.cwd(), currentDir],
    });
    const mod = req(resolved) as { default?: unknown } | unknown;
    return mod && typeof mod === 'object' && 'default' in mod ? mod.default : mod;
  } catch {
    return undefined;
  }
}

/**
 * Builds the complete Tailwind configuration for an Agent Fabric service:
 * `afPreset`, class/data-attribute `darkMode`, content globs including core's
 * built UI/Next files, and `@tailwindcss/typography` when installed.
 */
export function serviceTailwindConfig(
  options: ServiceTailwindConfigOptions = {},
): ServiceTailwindConfig {
  const currentDir = resolveCurrentDir();
  const packageRoot = dirname(dirname(currentDir));
  const content = Array.from(
    new Set([
      './src/**/*.{ts,tsx}',
      ...(options.content ?? []),
      join(packageRoot, 'dist/ui/**/*.js'),
      join(packageRoot, 'dist/next/**/*.js'),
    ]),
  );

  const typography = loadTypographyPlugin(currentDir);

  return {
    content,
    darkMode: ['class', '[data-theme="dark"]'],
    presets: [afPreset],
    plugins: typography ? [typography] : [],
  };
}
