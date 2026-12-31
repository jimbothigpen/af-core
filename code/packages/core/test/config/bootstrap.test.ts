import {
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  loadBootstrapConfig,
  resolveBootstrapPath,
  type BootstrapConfig,
  type BootstrapConfigOptions,
} from '../../src/config/index.js';

describe('bootstrap config', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'af-bootstrap-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('resolveBootstrapPath', () => {
    it('returns the resolved explicit path when provided', () => {
      const explicit = join(tempDir, 'custom', 'bootstrap.json');
      const options: BootstrapConfigOptions = { path: explicit };
      expect(resolveBootstrapPath(options)).toBe(resolve(explicit));
    });

    it('uses AF_BOOTSTRAP_PATH from env when path is omitted', () => {
      const envPath = join(tempDir, 'env-bootstrap.json');
      expect(
        resolveBootstrapPath({
          env: { AF_BOOTSTRAP_PATH: envPath, HOME: tempDir },
        }),
      ).toBe(resolve(envPath));
    });

    it('uses XDG_CONFIG_HOME when AF_BOOTSTRAP_PATH is unset', () => {
      const xdgDir = join(tempDir, 'xdg');
      expect(
        resolveBootstrapPath({
          env: { XDG_CONFIG_HOME: xdgDir, HOME: tempDir },
        }),
      ).toBe(join(resolve(xdgDir), 'agent-fabric', 'bootstrap.json'));
    });

    it('falls back to HOME/.config/agent-fabric/bootstrap.json', () => {
      expect(
        resolveBootstrapPath({
          env: { HOME: tempDir },
        }),
      ).toBe(join(resolve(tempDir), '.config', 'agent-fabric', 'bootstrap.json'));
    });
  });

  describe('loadBootstrapConfig', () => {
    it('returns an empty object when the bootstrap file does not exist', () => {
      const filePath = join(tempDir, 'missing', 'bootstrap.json');
      expect(loadBootstrapConfig({ path: filePath })).toEqual({});
    });

    it('reads a JSON configuration', () => {
      const filePath = join(tempDir, 'bootstrap.json');
      const payload: BootstrapConfig = {
        adminToken: 'secret-token',
        nested: { enabled: true, retries: 3 },
      };
      writeFileSync(filePath, JSON.stringify(payload));

      expect(loadBootstrapConfig({ path: filePath })).toEqual(payload);
    });

    it('throws a clear error on invalid JSON', () => {
      const filePath = join(tempDir, 'corrupt.json');
      writeFileSync(filePath, '{ not valid json', 'utf8');

      expect(() => loadBootstrapConfig({ path: filePath })).toThrow(
        /Invalid bootstrap config JSON/,
      );
    });

    it('throws a clear error when JSON root is not an object', () => {
      const filePath = join(tempDir, 'array.json');
      writeFileSync(filePath, '["not", "an", "object"]', 'utf8');

      expect(() => loadBootstrapConfig({ path: filePath })).toThrow(
        /expected a JSON object/,
      );
    });
  });
});
