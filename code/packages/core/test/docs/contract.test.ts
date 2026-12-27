import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateContractDoc } from '../../../../scripts/generate-contract-doc.mjs';
import {
  catalogue,
  coreEnv,
  errorCodes,
  httpContract,
  listContract,
  mcpContract,
} from '../../src/contract/index.js';

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)), '../../..');

describe('docs/CONTRACT.md', () => {
  it('matches the contract tables exactly', () => {
    const expected = generateContractDoc({ coreEnv, httpContract, errorCodes, mcpContract, catalogue, listContract });
    const actual = readFileSync(join(repoRoot, 'docs', 'CONTRACT.md'), 'utf8');
    expect(actual).toBe(expected);
  });
});
