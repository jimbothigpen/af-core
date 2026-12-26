# core-355 verification

- Base: `792ec887394e359105646bad001d4f725aeefa85` (`batch-38`).
- Branch: `review/d347e257-792ec88`.
- Red commit: `60a3886013b435b8b582984da989b307d2036a2b`.
- Fix commit: `f7268c79b68c955192a23ff1aee728bd0e6a5778`, cherry-picked from `271e76bcff52e3d59640d16db86b3351533892d9`.
- Host: `ai01`; verification completed `2026-12-26T22:28:34Z`.

## Regression proof

`npm ci` ran before tests. All npm/build/test commands ran from `code/` under `env -i HOME="$HOME" PATH="$PATH"`.

On the base plus tests, `npm test --workspace=@agent-fabric/core -- test/mcp/events-recheck.test.ts` reported **4 failed, 5 passed**:

- Rejection 503: only one recheck instead of at least two; stream ended prematurely.
- Rejection 429: only one recheck instead of at least two; stream ended prematurely.
- `x-api-key`: only one recheck instead of at least two; original header was lost.
- Subject change: expected forbidden stream error, received none.

After cherry-picking the supplied fix, the same command reported **9 passed**. Rejection tests check continued event delivery and logged failures across multiple rechecks, recovery, then forbidden termination and audit on 401. API-key test checks delivery after two rechecks and retained key headers. Subject-change test checks forbidden termination and an audit attributed to the original owner.

## Final checks

| Command | Result |
| --- | --- |
| `npm ci` | Passed; audit reported one low-severity dependency vulnerability |
| `npm run build` | Passed |
| `npm run typecheck` | Passed |
| `npm test --workspace=@agent-fabric/core` | 121 files passed, 4 skipped; 2131 tests passed, 102 skipped |
| `npm test` | Passed across workspace and release-script tests |
| `node packages/verify/dist/cli.js packages/core` | 5/5 checks passed |
| `git diff --check` | Passed |

Verifier emitted an informational existing-handler note: `src/mcp/protocol.ts:20: createMcpHandler without toolPrefix`.

No live external authentication service was exercised. Tests use an in-process MCP handler and SDK transport. Optional skipped integrations were not verified. No restart, launch, token, bootstrap, SSH, or tmux scripts were executed.
