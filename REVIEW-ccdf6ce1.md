# Independent review: secret redaction and Redis fixes

- Task: `ccdf6ce1-0834-4585-8c61-26c5d64b74c3`
- Type: recon / exact-SHA independent review
- Base: `28ead4b379b7f15c9958821962f4c63d701c8e68`
- Origin verification: `git fetch origin --prune` and `git ls-remote origin` confirmed the base and every candidate tip below.

## Candidate decisions

### ACCEPT — `e162eee433e07db04d2ef9ae1de5c359de0cc208`

Branch: `review/f1fb592b-e162eee`

`code/packages/core/src/config/env.ts:14-19` changes the sole core `*_FILE` filesystem reader to throw exactly `Failed to read <NAME>_FILE`, without path, OS failure text, or retained raw error cause. It preserves file precedence, success reads, newline trimming, inline fallback for an empty `*_FILE`, and missing-variable behavior.

`code/packages/core/test/config/env.test.ts:48-63` verifies message and cause do not expose path or OS error. The red commit `e0ae23375d648f3474801b31ba8976f138f2edce` fails that focused regression (1 failed, 24 passed); the candidate passes (25 passed).

Audit: all core `*_FILE` callers use `getEnvOrFile`; config, storage, secrets, and Redis callers therefore receive the redacted error. `src/storage/index.ts:136` reads user storage objects rather than environment secret files. `src/mcp/skills.ts:417,493,504` reads skill content rather than `*_FILE` secrets. No alternate core `*_FILE` reader was found.

Candidate worker evidence was available and reviewed at `/var/tmp/af-review-bundles/f1fb592b-e162eee.evidence.json`; its bundle verified successfully. No report was committed on its review branch.

### ACCEPT — `9dd04b018672335531fef4b2460d4c4f41592c41`

Branch: `review/f1300582-9dd04b0`

`code/packages/core/src/cache/client.ts:96-140` tracks per-client/per-channel listeners, installs/removes the exact listener, retains the Redis channel until the last same-channel handler stops, unsubscribes only that channel, and makes repeated cleanup a no-op. The checks at `119`, `133-139`, and idempotency guard at `128-131` satisfy the listener-isolation requirements.

`code/packages/core/test/cache/client.test.ts:63-125` covers listener baseline restoration, same-channel handler independence/channel persistence, different-channel cleanup isolation, and repeated cleanup safety. The red commit `c2de37e12f26f2bf5ff88a17fd41c7a598c4dacc` fails 4 focused tests; candidate passes 9. No candidate report/bundle/evidence file was accessible at the specified `f1300582-9dd04b0` paths, so no claims from it were relied on.

Coverage gap: no test models a failed or pending `subscribe()` followed by cleanup; existing behavior intentionally remains best-effort and unchanged for this case.

### ACCEPT — `1b85df06fccec3b5767641b3d292634f884b2fa3`

Branch: `review/e4a7a310-1b85df0`

`code/packages/core/src/cache/client.ts:37-49` adds `createRedisClientFromEnv`, delegates all canonical environment parsing to `resolveRedisConfig`, preserves existing exports, returns null for memory, and logs sentinel-over-URL precedence with a fixed message that contains neither URL nor credentials.

Canonical settings are resolved in `code/packages/core/src/cache/config.ts:37-53`: `REDIS_URL`, `REDIS_SENTINELS`, `REDIS_MASTER_NAME`, `REDIS_USERNAME`, `REDIS_PASSWORD`/`REDIS_PASSWORD_FILE`, `REDIS_SENTINEL_USERNAME`, `REDIS_SENTINEL_PASSWORD`/`REDIS_SENTINEL_PASSWORD_FILE`, `REDIS_KEY_PREFIX`, `REDIS_DB`, and `REDIS_TLS`. `getEnvOrFile` supplies the `_FILE` variants. `code/packages/core/src/cache/config.ts:69-94` now applies `keyPrefix` to constructed Redis options.

`code/packages/core/test/cache/client-from-env.test.ts:46-128` covers memory, standalone URL/options, default and configured prefix, sentinel options/credentials, secret-safe precedence logging, and URL-only no-log behavior. The red commit `710408d28d89595cf0ce96fe643c03df4f587107` fails all 6 focused tests; candidate passes 6. Removing the key-prefix option locally made 2 focused tests fail, confirming the regression test kills that mutant.

The supplied e4 bundle verified successfully. No supplied e4 evidence JSON or committed worker report was accessible. Candidate documentation/report completeness is therefore incomplete, but code and tests support acceptance.

## Commands and results

| Command | Result |
| --- | --- |
| `git fetch origin --prune` | exit 0 |
| `git ls-remote origin` | base and all three required tips matched |
| `git bundle verify /var/tmp/af-review-bundles/f1fb592b-e162eee.bundle` | verified |
| `git bundle verify /var/tmp/af-review-bundles/e4a7a310-1b85df0.bundle` | verified |
| `npm ci` in `code/` | exit 0 |
| `npx vitest run test/config/env.test.ts` at e162eee | exit 0, 25 passed |
| `npx vitest run` at e162eee | exit 0, 69 files / 1137 passed |
| `npx tsc --noEmit` at e162eee | exit 0 |
| red secret test at e0ae233 | exit 1, 1 failed / 24 passed |
| `npx vitest run test/cache/client.test.ts` at 9dd04b0 | exit 0, 9 passed |
| `npx vitest run` at 9dd04b0 | exit 0, 69 files / 1141 passed |
| `npx tsc --noEmit` at 9dd04b0 | exit 0 |
| red listener test at c2de37e | exit 1, 4 failed / 5 passed |
| `npx vitest run test/cache/client-from-env.test.ts` at 1b85df0 | exit 0, 6 passed |
| `npx vitest run` at 1b85df0 | exit 0, 70 files / 1143 passed |
| `npx tsc --noEmit` at 1b85df0 | exit 0 |
| red factory test at 710408d | exit 1, 6 failed |
| key-prefix removal mutant against 1b85df0 focused test | exit 1, 2 failed / 4 passed |

## What was not verified

- No live Redis server, secret provider, or production filesystem was used.
- Full workspace test was not rerun because the requested relevant core suites and typechecks passed independently; candidate reports' historical workspace counts were not treated as independent proof.
- No source changes were made to candidate commits.
