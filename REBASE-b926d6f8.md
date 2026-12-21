# Rebase report — three core fixes onto accepted SQLite main

- Task: `b926d6f8-258b-471f-936f-6f07948633b5`
- Type: code (integration only)
- Coordinator: GO7a44f219
- New base: `39849d7722314f0c355bdc4e747a8d45e00dfbd7` (origin/main)
- Old base: `28ead4b379b7f15c9958821962f4c63d701c8e68`

Each original review branch carried two commits (a red test commit followed by a
fix commit) on top of the old base `28ead4b`. Each was rebased onto the exact new
main via `git rebase --onto origin/main 28ead4b <branch>`. No conflicts occurred:
the two new main commits (`041e847` test + `39849d7` fix) touch only
`code/packages/core/src/db/client.ts` and `code/packages/core/test/db/db.test.ts`,
which no candidate branch modifies.

## Original/tip mapping (old base -> new base)

| Component | Old red | Old tip | New red | New tip |
| --- | --- | --- | --- | --- |
| secret   | `e0ae23375d648f3474801b31ba8976f138f2edce` | `e162eee433e07db04d2ef9ae1de5c359de0cc208` | `e1c24522e8b5dadf3bab881d0a56d93a811a1123` | `f16bf04666e2ec72681ae1c1f5af6a04645221f2` |
| listener | `c2de37e12f26f2bf5ff88a17fd41c7a598c4dacc` | `9dd04b018672335531fef4b2460d4c4f41592c41` | `158e4c8b2417a82e074b61f61dff43adef205323` | `d069e14c98cf3f353b7d307ffa1430f48908d886` |
| factory  | `710408d28d89595cf0ce96fe643c03df4f587107` | `1b85df06fccec3b5767641b3d292634f884b2fa3` | `acf1d066ef1055d99fa9469a7a826a5a92f25d09` | `c838ed1f89ee628ac37f208c57887aa4a6dc4d7f` |

## New durable branches (pushed to origin)

| Branch | Tip |
| --- | --- |
| `review/b926d6f8-secret-f16bf04` | `f16bf04666e2ec72681ae1c1f5af6a04645221f2` |
| `review/b926d6f8-listener-d069e14` | `d069e14c98cf3f353b7d307ffa1430f48908d886` |
| `review/b926d6f8-factory-c838ed1` | `c838ed1f89ee628ac37f208c57887aa4a6dc4d7f` |

## Range-diff (scope unchanged, all patch-equal)

```
$ git range-diff 28ead4b..origin/review/f1fb592b-e162eee 39849d7..rebase-secret
1:  e0ae233 = 1:  e1c2452 test(config): cover redacted secret file read errors
2:  e162eee = 2:  f16bf04 fix(config): redact secret file read failures

$ git range-diff 28ead4b..origin/review/f1300582-9dd04b0 39849d7..rebase-listener
1:  c2de37e = 1:  158e4c8 test(cache): cover subscription listener cleanup
2:  9dd04b0 = 2:  d069e14 fix(cache): clean up Redis subscription listeners

$ git range-diff 28ead4b..origin/review/e4a7a310-1b85df0 39849d7..rebase-factory
1:  710408d = 1:  acf1d06 test(cache): failing regression tests for createRedisClientFromEnv
2:  1b85df0 = 2:  c838ed1 feat(cache): create Redis clients from environment
```

`=` means patch-identical; no implementation change beyond the rebase.

## Per-branch test results (after rebase)

| Branch | Focused (fix) | Full core suite | Typecheck | Red commit (focused) |
| --- | --- | --- | --- | --- |
| secret   | 25 passed | 69 files / 1138 passed | exit 0 | 1 failed / 24 passed |
| listener | 9 passed  | 69 files / 1142 passed | exit 0 | 4 failed / 5 passed |
| factory  | 6 passed  | 70 files / 1144 passed | exit 0 | 6 failed |

TDD red/fix relationship preserved on each rebased branch: the red commit fails
its focused regression and the fix commit makes it pass.

## Commands

```
# clone / fetch
git clone git@github.com:jimbothigpen/af-core.git /var/tmp/af-wt/af-core-b926d6f8
git fetch origin --prune

# rebase each branch onto exact new main (no conflicts)
git rebase --onto origin/main 28ead4b origin/review/f1fb592b-e162eee   # -> f16bf04
git rebase --onto origin/main 28ead4b origin/review/f1300582-9dd04b0   # -> d069e14
git rebase --onto origin/main 28ead4b origin/review/e4a7a310-1b85df0   # -> c838ed1

# deps
cd code && npm ci

# per-branch verification (fix tip)
git checkout rebase-secret    && (cd code/packages/core && npx vitest run test/config/env.test.ts)  # 25 passed
git checkout rebase-secret    && (cd code/packages/core && npx vitest run)                        # 69 files / 1138 passed
git checkout rebase-secret    && (cd code/packages/core && npx tsc --noEmit)                      # exit 0
git checkout e1c2452          && (cd code/packages/core && npx vitest run test/config/env.test.ts)  # 1 failed / 24 passed (red)

git checkout rebase-listener  && (cd code/packages/core && npx vitest run test/cache/client.test.ts) # 9 passed
git checkout rebase-listener  && (cd code/packages/core && npx vitest run)                         # 69 files / 1142 passed
git checkout rebase-listener  && (cd code/packages/core && npx tsc --noEmit)                       # exit 0
git checkout 158e4c8          && (cd code/packages/core && npx vitest run test/cache/client.test.ts) # 4 failed / 5 passed (red)

git checkout rebase-factory   && (cd code/packages/core && npx vitest run test/cache/client-from-env.test.ts) # 6 passed
git checkout rebase-factory   && (cd code/packages/core && npx vitest run)                         # 70 files / 1144 passed
git checkout rebase-factory   && (cd code/packages/core && npx tsc --noEmit)                       # exit 0
git checkout acf1d06          && (cd code/packages/core && npx vitest run test/cache/client-from-env.test.ts) # 6 failed (red)

# push durable branches
git push origin rebase-secret:review/b926d6f8-secret-f16bf04
git push origin rebase-listener:review/b926d6f8-listener-d069e14
git push origin rebase-factory:review/b926d6f8-factory-c838ed1
```

## What was not verified

- No live Redis server, secret provider, or production filesystem.
- Workspace-level `npm test` was not run as a single aggregate; the relevant core
  suites and typechecks above were run per branch independently, matching the
  accepted review methodology.
- The accepted independent review (report branch `review/ccdf6ce1-6098357`) was
  read and its ACCEPT decisions and exact SHAs were relied on; originals were not
  re-reviewed independently.

No edits to candidate commits beyond rebase conflict resolution (none required).
No reports/ files were added to any candidate branch.