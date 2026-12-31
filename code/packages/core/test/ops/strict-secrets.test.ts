import { describe, expect, it } from 'vitest';
import { containsSecret, redactText, REDACTED } from '../../src/ops/index.js';

describe('strict secret detection and redaction', () => {
  it('refuses incomplete markers and opaque values without changing default behavior', () => {
    for (const text of ['A'.repeat(64), 'Z'.repeat(40), 'af_live_', 'hvs.x', 'Bearer abc', 'PRIVATE KEY']) {
      expect(containsSecret(text)).toBe(false);
      expect(containsSecret(text, { strict: true })).toBe(true);
      expect(redactText(text, { strict: true })).toContain(REDACTED);
    }
  });

  it('accepts SHA-1 hashes and ordinary paths, including long segments', () => {
    for (const text of ['a94c88a5f1fa8649e5e65170db3a39bc3a751cd2', '/opt/project/src/driver/validate.ts', '/home/user/' + 'x'.repeat(50) + '/file.txt', 'src/driver/validate.ts']) {
      expect(containsSecret(text, { strict: true })).toBe(false);
      expect(redactText(text, { strict: true })).toBe(text);
    }
  });

  it('detects embedded secrets without matching a partial SHA or path', () => {
    expect(containsSecret('credential: ' + 'Z'.repeat(40), { strict: true })).toBe(true);
    expect(redactText('credential: ' + 'Z'.repeat(40), { strict: true })).toBe('credential: ' + REDACTED);
    expect(containsSecret('commit a94c88a5f1fa8649e5e65170db3a39bc3a751cd2', { strict: true })).toBe(false);
  });
});
