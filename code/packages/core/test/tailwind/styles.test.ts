import { describe, expect, it, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const distStyles = join(packageRoot, 'dist/styles.css');
const sourceStyles = join(packageRoot, 'src/styles/styles.css');
const packageJson = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
  exports: Record<string, unknown>;
};

// The stylesheet is copied during `npm run build`; emit it on demand when
// `dist/` is absent (e.g. tests before a full build).
beforeAll(() => {
  if (existsSync(distStyles)) return;
  execFileSync(process.execPath, [join(packageRoot, 'scripts/copy-styles.mjs')], { stdio: 'ignore' });
}, 30_000);

describe('@agent-fabric/core/styles.css', () => {
  it('exports ./styles and ./styles.css from the package manifest', () => {
    expect(packageJson.exports['./styles']).toBe('./dist/styles.css');
    expect(packageJson.exports['./styles.css']).toBe('./dist/styles.css');
  });

  it('ships dist/styles.css matching the source stylesheet', () => {
    expect(existsSync(distStyles)).toBe(true);
    expect(readFileSync(distStyles, 'utf8')).toBe(readFileSync(sourceStyles, 'utf8'));
  });

  it('defines thin token-matched scrollbars for light and dark themes', () => {
    const css = readFileSync(distStyles, 'utf8');
    expect(css).toContain('scrollbar-width: thin');
    expect(css).toContain('*::-webkit-scrollbar');
    expect(css).toContain('width: 6px');
    expect(css).toContain("html[data-theme='dark']");
    expect(css).toContain('html.dark');
    expect(css).toContain('prefers-color-scheme: dark');
    expect(css).toContain('--af-scrollbar-thumb: #e4e4dc');
    expect(css).toContain('--af-scrollbar-thumb: #232323');
  });

  it('sets smooth scrolling and the #fcfcf9 / #0a0a0a body surfaces', () => {
    const css = readFileSync(distStyles, 'utf8');
    expect(css).toContain('scroll-behavior: smooth');
    expect(css).toContain('--af-surface: #fcfcf9');
    expect(css).toContain('--af-surface: #0a0a0a');
    expect(css).toContain('--af-text: #0a0a0a');
    expect(css).toContain('--af-text: #fcfcf9');
    expect(css).toContain('background-color: var(--af-surface)');
    expect(css).toContain('color: var(--af-text)');
  });

  it('sets 16px input font-size on mobile and omits global * transition rules', () => {
    const css = readFileSync(distStyles, 'utf8');
    expect(css).toMatch(/@media\s*\(max-width:\s*767px\)[\s\S]*input[\s\S]*font-size:\s*16px/);
    expect(css).not.toMatch(/\*\s*\{[^}]*transition\s*:/);
  });

  it('exports shared accent, status, typography, and radius tokens', () => {
    const css = readFileSync(distStyles, 'utf8');
    expect(css).toContain('--af-accent: #0ea5e9');
    expect(css).toContain('--af-accent-hover: #0284c7');
    expect(css).toContain('--af-accent-filled: #0369a1');
    expect(css).toContain('--af-status-success: #10b981');
    expect(css).toContain('--af-status-warning: #f59e0b');
    expect(css).toContain('--af-status-error: #ef4444');
    expect(css).toContain('--af-status-danger: #b91c1c');
    expect(css).toContain('--af-status-info: #8b5cf6');
    expect(css).toContain('--af-font-sans:');
    expect(css).toContain('--af-font-mono:');
    expect(css).toContain('--af-radius: 0.75rem');
    expect(css).toContain('font-family: var(--af-font-sans)');
  });
});
describe('@agent-fabric/core/styles.css Montserrat', () => {
  beforeAll(() => {
    execFileSync(process.execPath, [join(packageRoot, 'scripts/copy-styles.mjs')], { stdio: 'ignore' });
  }, 30_000);

  it('declares Montserrat from files the package ships, so CSP font-src self allows it', () => {
    const css = readFileSync(distStyles, 'utf8');
    const faces = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
    expect(faces.length).toBeGreaterThan(0);
    for (const face of faces) {
      expect(face).toContain("font-family: 'Montserrat'");
      const url = /url\('([^']+)'\)/.exec(face)?.[1] ?? '';
      expect(url.startsWith('./fonts/')).toBe(true);
      expect(readFileSync(join(packageRoot, 'dist', url)).subarray(0, 4).toString()).toBe('wOF2');
    }
    expect(css).toContain('U+20-7E');
    expect(css).not.toMatch(/https?:\/\//);
    expect(readFileSync(join(packageRoot, 'dist/fonts/LICENSE'), 'utf8')).toContain('SIL OPEN FONT LICENSE');
  });
});
