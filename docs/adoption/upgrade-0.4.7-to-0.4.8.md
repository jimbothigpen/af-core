# Upgrade from 0.4.7 to 0.4.8

What a service changes. Full list: `code/CHANGELOG.md`. Bump `@agent-fabric/core`, `@agent-fabric/models` and `@agent-fabric/verify` together.

## Breaking

- **Migration step errors wrapped in `MigrationError`** (core-998). `runAdvisoryMigrations` now wraps any error thrown inside a migration step (other than `TableShapeError`) in `MigrationError`, with the original error on `error.cause`. A service that throws its own error inside a step and checks it with `instanceof` (such as `af-rsch` optional steps) must unwrap `error instanceof MigrationError ? error.cause : error`.
- **Placeholder fragments in secrets** (core-994). `assertSecrets` and `validateSecret` now refuse secrets containing a placeholder fragment (`change-me`, `changeme`, `change_me`, `replace-me`, `replace_me`, `replaceme`, `placeholder`, in any case). Replace any dev or test secret containing those substrings.
