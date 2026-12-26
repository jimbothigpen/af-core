import { describe, expect, it } from 'vitest';
import { UnknownSettingError, defineSettings } from '../../src/config/schema.js';

describe('defineSettings', () => {
  it('registers known keys with type, secret, default, and env metadata', () => {
    const schema = defineSettings({
      siteName: { type: 'string', default: 'Agent Fabric', env: 'SITE_NAME' },
      maxRetries: { type: 'int', default: 3, env: 'MAX_RETRIES' },
      featureFlag: { type: 'boolean', default: false },
      apiKey: { type: 'string', secret: true, env: 'API_KEY' },
      llm: { type: 'json', secretPaths: ['apiKey', 'auth.token'] },
    });

    expect(schema.keys).toEqual(['siteName', 'maxRetries', 'featureFlag', 'apiKey', 'llm']);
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

  it('rejects invalid setting definitions at definition time', () => {
    expect(() => defineSettings({ '': { type: 'string' } })).toThrow();
    expect(() => defineSettings({ bad: { type: 'invalid' as never } })).toThrow();
    expect(() => defineSettings({ badEnv: { type: 'string', env: '' } })).toThrow();
  });
});
