import { describe, expect, it } from 'vitest';
import {
  accentColors,
  afColors,
  afPreset,
  afTheme,
  darkColors,
  fontFamily,
  iconPalette,
  lightColors,
  statusColors,
} from '../../src/tailwind/index.js';

describe('@agent-fabric/core/tailwind tokens', () => {
  it('exposes the documented light surface ramp', () => {
    expect(lightColors).toEqual({
      primary: '#fcfcf9',
      secondary: '#f3f3ee',
      200: '#e4e4dc',
      300: '#d3d3c8',
    });
  });

  it('exposes the documented dark surface ramp', () => {
    expect(darkColors).toEqual({
      primary: '#0a0a0a',
      secondary: '#111111',
      200: '#232323',
      300: '#333333',
    });
  });

  it('uses sky-500/sky-600 as the accent ramp', () => {
    expect(accentColors).toEqual({ 500: '#0ea5e9', 600: '#0284c7', filled: '#0369a1' });
  });

  it('defines the semantic status palette', () => {
    expect(statusColors).toEqual({
      success: '#10b981',
      warning: '#f59e0b',
      error: '#ef4444',
      danger: '#b91c1c',
      info: '#8b5cf6',
    });
  });

  it('groups every token under afColors', () => {
    expect(afColors.light).toBe(lightColors);
    expect(afColors.dark).toBe(darkColors);
    expect(afColors.accent).toBe(accentColors);
    expect(afColors.status).toBe(statusColors);
  });

  it('uses the next/font Montserrat variable + monospace typography', () => {
    expect(fontFamily.sans[0]).toBe('var(--font-montserrat)');
    expect(fontFamily.sans[1]).toBe('Montserrat');
    expect(fontFamily.mono[0]).toBe('ui-monospace');
  });

  it('defines the suite icon palette', () => {
    expect(iconPalette).toEqual({
      badge: '#0a0a0a',
      border: '#232323',
      accent: '#38bdf8',
      glyph: '#f8fafc',
    });
  });

  it('builds a Tailwind preset extending the theme', () => {
    expect(afPreset.theme.extend).toBe(afTheme);
    expect(afTheme.colors['af-light']).toBe(lightColors);
    expect(afTheme.colors['af-accent']).toBe(accentColors);
    expect(afTheme.colors.light).toBe(lightColors);
    expect(afTheme.colors.dark).toBe(darkColors);
    expect(afTheme.fontFamily.sans?.[0]).toBe('var(--font-montserrat)');
    expect(afTheme.borderRadius.af).toBe('0.75rem');
  });
});
