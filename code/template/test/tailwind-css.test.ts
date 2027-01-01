import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import { describe, expect, it } from 'vitest';
import tailwindConfig from '../tailwind.config.mjs';

describe('template tailwind CSS build', () => {
  it('includes core Next shell utilities', async () => {
    expect(tailwindConfig.content.some((entry) => String(entry).includes('dist/next/'))).toBe(true);
  });

  it('includes @agent-fabric/core/ui utility classes such as .md:hidden', async () => {
    const cssPath = resolve(import.meta.dirname, '..', 'src', 'app', 'globals.css');
    const inputCss = readFileSync(cssPath, 'utf8');
    const result = await postcss([
      tailwindcss({
        ...tailwindConfig,
        content: tailwindConfig.content.map((entry) =>
          typeof entry === 'string' && entry.startsWith('./')
            ? resolve(import.meta.dirname, '..', entry)
            : entry,
        ),
      }),
    ]).process(inputCss, { from: cssPath });

    expect(result.css).toContain('.md\\:hidden');
    expect(result.css).toContain('.space-y-3');
    expect(result.css).toContain('.space-y-2');
    expect(result.css).toContain('.gap-2');
    expect(result.css).toContain('.gap-3');
    expect(result.css).toContain('.rounded-af');
  });
});
