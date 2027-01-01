# Upgrading from 0.4.26 to 0.4.27

## Breaking: every standard settings section is required

`standardSettingsSections` no longer drops a part that is not passed. A missing part is a type error, and throws when the page is built (also for callers without types, and for `undefined`, `null` or `false`). `agents` no longer defaults to `true`.

For each of `authentication`, `general`, `preferences`, `apiKeys`, `providers`, `modelRoles`, `agents`, `mcpServers`, `infrastructure` and `audit`, pass one of:

| Value | Result |
| --- | --- |
| props, or `true` where accepted | the section |
| `{ unavailable: 'reason' }` | the section, locked, with the reason; `af-verify` `settings-sections` does not count it (see below) |
| `{ exception: { reason, approvedBy } }` | no section; only for an exception that was approved, and `af-verify` needs the matching `settingsSections.exceptions` entry in `af-verify.json` |

- `true` is accepted for `preferences`, `providers`, `modelRoles`, `agents`, `mcpServers` and `infrastructure`.
- `authentication` cannot be left out.
- `general` stays hidden when its schema has no keys: pass `{ schema }` even then.
- Admin-only sections (`general`, `providers`, `models`, `agents`, `infrastructure`, `audit`) still show only to admins, but their parts are required for every user.
- A part built as `condition ? props : undefined` now throws; use `{ unavailable: 'reason' }` in the other branch.
- `af-verify` check `settings-sections` does not accept `{ unavailable: 'reason' }` as the section: a service passes the section's props (or `true` where accepted) and serves its route, or adds an approved `settingsSections.exceptions` entry to `af-verify.json` (`id`, `reason`, `approvedBy`). An `{ exception: ... }` written only in the source is not enough.

## Steps

1. Run the type check: it names the missing parts.
2. Add `agents: true` if you relied on the default.
3. For `infrastructure`, serve `createInfraSettingsRoutes` at `/api/infra-settings` (see the core README) and pass the section (`infrastructure: true` or its props). Until both are in place, `af-verify` check `settings-sections` fails unless `af-verify.json` has an approved `settingsSections.exceptions` entry for `infrastructure` (`id`, `reason`, `approvedBy`); an `{ unavailable: 'reason' }` placeholder does not satisfy the check.
