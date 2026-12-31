# Infrastructure settings from core

`createInfraSettingsRoutes` (`@agent-fabric/core/config`) serves `/api/infra-settings`. Pass a `store` and drop the service's own validation, masking, health checks and connection tests.

## What the service passes

| Option | Content |
| --- | --- |
| `authorize`, `audit`, `csrf` | As for the other admin routes |
| `store.environment()` | `{ version?, dbBackend, postgres, redis, s3 }` from the environment; leave a section out when the service has none |
| `store.saved()` | Optional: the environment with the saved values over it |
| `store.save(patch)` | Optional: keeps the changed sections (complete, secrets resolved). Without it the settings are locked and only the configured connection can be tested |
| `database()` | The running `DbClient`, for the database health check and test |
| `checks`, `testers` | Optional replacements, for example a health check of local blob storage. Only `ok` leaves the server |

A section may only be saved with fields it already has, each of the same type; give every field a value in `environment()`.

## Rules core applies

- Secrets (`redis.password`, `redis.sentinelPassword`, `s3.accessKey`, `s3.secretKey` and other secret-like names) leave as `********`; sent back, it keeps the stored value.
- A stored secret is not carried to another address (`redis.url`, `host`, `port`, `sentinelHosts`; `s3.endpoint`), by a save or a test.
- An address the environment sets cannot be cleared.
- A new S3 endpoint needs both keys, so the AWS credentials of the host are not used.
- Error texts stay on the server (`onError`).
- `INFRA_CONFIG_LOCKED` refuses saves.

## Database settings

They come from the environment and are never saved. With `NODE_ENV=production` the route does not return, check or test them and the settings page has no database card. Elsewhere the card is read-only, with a connection test.

In production, read database settings from the environment only: the route does not change how your service starts, so ignore a `postgres` or `dbBackend` value saved earlier.

## Disk

Core keeps nothing on disk for these routes. A service must not require a persistent disk: keep saved values in the database or leave `save` out.

## Steps

1. Replace the service's handler with `createInfraSettingsRoutes({ authorize, audit, csrf, store, database })`.
2. Delete its validation, masking, secret checks and connection tests.
3. Keep `environment`, `saved` and `save`; make `save` accept `redis`, `s3` and `version`.

## How to go back

Pass `getConfig`, `saveConfig`, `healthCheck` and `testTarget` instead of `store`. The database rules above still apply.
