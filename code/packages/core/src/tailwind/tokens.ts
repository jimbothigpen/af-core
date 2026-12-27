/**
 * Design tokens for the Agent Fabric suite (docs/ARCHITECTURE.md §2.8).
 *
 * A single source of truth for the light/dark surfaces, the `sky` accent, the
 * status colours, and the typography stack shared by every `af-*` service.
 */

/** Light-theme surface ramp. */
export const lightColors = {
  primary: '#fcfcf9',
  secondary: '#f3f3ee',
  200: '#e4e4dc',
  300: '#d3d3c8',
} as const;

/** Dark-theme surface ramp. */
export const darkColors = {
  primary: '#0a0a0a',
  secondary: '#111111',
  200: '#232323',
  300: '#333333',
} as const;

/** Accent ramp (`sky`). */
export const accentColors = {
  500: '#0ea5e9',
  600: '#0284c7',
  filled: '#0369a1',
} as const;

/** Semantic status colours. */
export const statusColors = {
  success: '#10b981',
  warning: '#f59e0b',
  error: '#ef4444',
  danger: '#b91c1c',
  info: '#8b5cf6',
} as const;

export type StatusKind = Exclude<keyof typeof statusColors, 'danger'>;

/** Typography stacks. */
export const fontFamily = {
  sans: ['var(--font-montserrat)', 'Montserrat', 'ui-sans-serif', 'system-ui', 'sans-serif'],
  mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
} as const;

/** The suite favicon/icon palette. */
export const iconPalette = {
  badge: '#0a0a0a',
  border: '#232323',
  accent: '#38bdf8',
  glyph: '#f8fafc',
} as const;

/** Every design token, grouped for programmatic access. */
export const afColors = {
  light: lightColors,
  dark: darkColors,
  accent: accentColors,
  status: statusColors,
} as const;
