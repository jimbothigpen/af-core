# Upgrade from 0.4.6 to 0.4.7

What a service changes. Full list: `code/CHANGELOG.md`. Bump `@agent-fabric/core`, `@agent-fabric/models` and `@agent-fabric/verify` together.

## Breaking

- **Standard model role names** (core-987). `scrubPii` now reads `pii_guard` (not `piiGuard`) and `transcribeAudio` no longer reads `audioUnderstanding` (`stt` has its own list of further models). Delete any `piiGuard` -> `pii_guard` translation in `getRoleSlot` (for example `name === 'piiGuard' ? 'pii_guard' : name`).
