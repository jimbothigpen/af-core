import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  loadBootstrapConfig,
  resolveBootstrapPath,
  saveBootstrapConfig,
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

    it('reads back saved JSON configuration', () => {
      const filePath = join(tempDir, 'bootstrap.json');
      const payload: BootstrapConfig = {
        adminToken: 'secret-token',
        nested: { enabled: true, retries: 3 },
      };
      saveBootstrapConfig(payload, { path: filePath });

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

  describe('saveBootstrapConfig', () => {
    it('creates parent directory with 0o700 and writes file with 0o600 mode', () => {
      const parentDir = join(tempDir, 'nested', 'config');
      const filePath = join(parentDir, 'bootstrap.json');

      saveBootstrapConfig({ apiKey: 'k_test_123' }, { path: filePath });

      expect(existsSync(filePath)).toBe(true);
      const dirMode = statSync(parentDir).mode & 0o777;
      const fileMode = statSync(filePath).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(fileMode).toBe(0o600);

      const raw = readFileSync(filePath, 'utf8');
      expect(JSON.parse(raw)).toEqual({ apiKey: 'k_test_123' });
    });

    it('writes atomically on overwrite without leaving temp files', () => {
      const filePath = join(tempDir, 'bootstrap.json');
      saveBootstrapConfig({ step: 1 }, { path: filePath });
      saveBootstrapConfig({ step: 2, active: true }, { path: filePath });

      expect(loadBootstrapConfig({ path: filePath })).toEqual({
        step: 2,
        active: true,
      });
      expect(statSync(filePath).mode & 0o777).toBe(0o600);

      const entries = readdirSync(tempDir);
      expect(entries).toEqual(['bootstrap.json']);
    });
  });
});
