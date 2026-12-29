import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { UnknownSettingError, defineSettings } from '../../src/config/schema.js';

describe('defineSettings', () => {
  it('registers known keys with type, label, secret, default, and env metadata', () => {
    const schema = defineSettings({
      siteName: { type: 'string', label: 'Site name', default: 'Agent Fabric', env: 'SITE_NAME' },
      maxRetries: { type: 'int', default: 3, env: 'MAX_RETRIES' },
      featureFlag: { type: 'boolean', default: false },
      apiKey: { type: 'string', secret: true, env: 'API_KEY' },
      llm: { type: 'json', secretPaths: ['apiKey', 'auth.token'] },
    });

    expect(schema.keys).toEqual(['siteName', 'maxRetries', 'featureFlag', 'apiKey', 'llm']);
    expect(schema.get('siteName')?.label).toBe('Site name');
    expect(schema.has('siteName')).toBe(true);
    expect(schema.has('unknownKey')).toBe(false);
    expect(schema.isSecret('apiKey')).toBe(true);
    expect(schema.isSecret('siteName')).toBe(false);
    expect(schema.getSecretPaths('llm')).toEqual(['apiKey', 'auth.token']);
    expect(schema.getDefault('maxRetries')).toBe(3);
    expect(schema.getEnvName('siteName')).toBe('SITE_NAME');
  });

  it('refuses unknown keys via assertKnownKey with UnknownSettingError', () => {
    const schema = defineSettings({
      host: { type: 'string' },
    });

    expect(() => schema.assertKnownKey('host')).not.toThrow();
    expect(() => schema.assertKnownKey('bogus')).toThrow(UnknownSettingError);
  });

  it('keeps `adminOnly` and refuses one that is not a boolean', () => {
    const schema = defineSettings({ admins: { type: 'string', adminOnly: true }, title: { type: 'string' } });
    expect(schema.get('admins')?.adminOnly).toBe(true);
    expect(schema.get('title')?.adminOnly).toBeUndefined();
    expect(() => defineSettings({ bad: { type: 'string', adminOnly: 'yes' as never } })).toThrow(/adminOnly/);
  });

  it('rejects invalid setting definitions at definition time', () => {
    expect(() => defineSettings({ '': { type: 'string' } })).toThrow();
    expect(() => defineSettings({ bad: { type: 'invalid' as never } })).toThrow();
    expect(() => defineSettings({ badEnv: { type: 'string', env: '' } })).toThrow();
    expect(() => defineSettings({ badLabel: { type: 'string', label: '   ' } })).toThrow();
  });
});

describe('@agent-fabric/core/config/schema browser bundle', () => {
  const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
  const workspaceRoot = resolve(packageRoot, '../..');

  it('bundles with esbuild (platform: browser) with no Node built-in modules', () => {
    const tempDir = mkdtempSync(join(workspaceRoot, '.tmp-schema-browser-test-'));
    const entryPath = join(tempDir, 'entry.ts');

    try {
      writeFileSync(
        entryPath,
        [
          "import { UnknownSettingError, defineSettings } from '@agent-fabric/core/config/schema';",
          '',
          'export const schema = defineSettings({',
          "  siteName: { type: 'string', default: 'Agent Fabric' },",
          '});',
          'export { UnknownSettingError };',
          '',
        ].join('\n'),
        'utf8',
      );

      const result = buildSync({
        entryPoints: [entryPath],
        bundle: true,
        platform: 'browser',
        format: 'esm',
        write: false,
        metafile: true,
      });

      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([]);
      expect(result.outputFiles).toHaveLength(1);

      const outputText = result.outputFiles[0]?.text ?? '';
      expect(outputText).toContain('UnknownSettingError');
      expect(outputText).not.toMatch(/["']node:[^"']+["']/);

      const inputs = Object.keys(result.metafile?.inputs ?? {});
      expect(inputs.some((input) => input.endsWith('dist/config/schema.js'))).toBe(true);
      expect(inputs.some((input) => input.startsWith('node:'))).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
