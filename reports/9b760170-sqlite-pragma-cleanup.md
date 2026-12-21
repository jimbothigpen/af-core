# SQLite pragma cleanup report

- Task: `9b760170-b0a9-406c-aa08-6e1d304d6f83`
- Base: `28ead4b379b7f15c9958821962f4c63d701c8e68`
- Review branch: `review/9b760170-041e847`
- Red test commit: `041e847d487175fb18c48b3943ffa2c2c9c73a38`
- Fix commit: `39849d7722314f0c355bdc4e747a8d45e00dfbd7`

## Change

`createSqliteClient` now wraps the three SQLite pragma calls in a `try`/`catch`. If any pragma setup call throws after construction, it closes the opened `better-sqlite3` handle and rethrows the original error. Successful initialization is unchanged.

Regression test spies on `BetterSqlite.prototype.pragma` and `close`, makes the first pragma throw a sentinel error, verifies the same error is rejected, and verifies `close` runs exactly once.

## Commands and results

| Command | Result |
| --- | --- |
| `cd code && npm ci` | passed |
| `cd code/packages/core && npx vitest run test/db/db.test.ts` before test addition | passed: 1 file, 18 tests |
| `cd code/packages/core && npx vitest run test/db/db.test.ts` at red commit | expected failure: 1 failed, 18 passed (19 total); `close` called 0 times |
| `cd code/packages/core && npx vitest run test/db/db.test.ts` after fix | passed: 1 file, 19 tests |
| targeted mutant: remove cleanup `try`/`catch`, run focused test, restore | expected failure: 1 failed, 18 passed (19 total); `close` called 0 times |
| `cd code/packages/core && npm run typecheck` | passed |
| `cd code/packages/core && npm test` | passed: 69 files, 1138 tests |
| `cd code && npm run typecheck` | failed outside scoped core change: `af-template` cannot resolve `@agent-fabric/core/*` package exports and has pre-existing template type errors; core package typecheck passed |

## Not verified

No Windows-specific SQLite handle behavior was exercised. Workspace-root typecheck was not green because dependent template workspace expects built core package exports; package-level core typecheck passed.
