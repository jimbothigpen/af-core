/** Many tests are CPU-bound (scrypt, TypeScript parsing, `next start`): one worker per core times them out on a busy host. */
import { availableParallelism } from 'node:os';
import { expect, it } from 'vitest';
import config from '../vitest.config.mjs';

it('bounds test workers and gives CPU-bound tests time on a loaded host', () => {
  expect(config.test?.maxWorkers).toBeGreaterThanOrEqual(1);
  expect(config.test?.maxWorkers).toBeLessThanOrEqual(Math.min(4, availableParallelism()));
  expect(config.test?.testTimeout).toBeGreaterThanOrEqual(60_000);
  expect(config.test?.hookTimeout).toBeGreaterThanOrEqual(60_000);
});
