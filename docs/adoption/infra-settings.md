# Infrastructure settings from core

`createInfraSettingsRoutes` (`@agent-fabric/core/config`) serves `/api/infra-settings`. Pass a `store` and drop the service's own validation, masking, health checks and connection tests.

## Saved values

Use `createDbInfraStore`. It keeps the `redis`, `s3` and `version` values in the service database (`app_config`, part of `coreMigrations`), each encrypted with `APP_ENCRYPTION_KEY`. Without that key a save is refused.

```ts
import { createDbInfraStore, createInfraSettingsRoutes, type InfraConfig, type InfraSettingsRoutesOptions } from '@agent-fabric/core/config';
import type { DbClient } from '@agent-fabric/core/db';

declare function getDb(): Promise<DbClient>;
declare function fromEnv(): InfraConfig;
declare const authorize: InfraSettingsRoutesOptions['authorize'];
declare const audit: InfraSettingsRoutesOptions['audit'];
declare const csrf: InfraSettingsRoutesOptions['csrf'];

const store = createDbInfraStore({ database: getDb, environment: () => fromEnv() });
const routes = createInfraSettingsRoutes({ authorize, audit, csrf, store, database: getDb });
// At startup, so that saved values apply:
const { redis, s3 } = await store.saved();
```

- Give every field that may be saved a value in `environment()` (empty text when unset).
- Only what differs from the environment is kept; the rest goes on following it. A saved address is kept with its secrets.
- A saved value that cannot be read (database down, wrong key) is an error. It is not replaced by the environment or overwritten.

### An existing `bootstrap.json`

It is found as before (`AF_BOOTSTRAP_PATH`, `XDG_CONFIG_HOME`, `HOME`) and imported for each section that has no saved row. It is never written; remove it after the import. Its `redis` and `s3` objects are read; for another layout pass `readBootstrap: (file) => ({ redis, s3 })`. Database settings in it are ignored: set them in the environment. An unreadable file is reported to `onImportError` and tried again at the next read. A value saved before the file could be read wins over it.

- With `APP_ENCRYPTION_KEY`, the imported values are saved as rows marked as imported. A server that the environment names (`redis` `url`, `host`, `port` or `sentinelHosts`; `s3` `endpoint`) wins over a marked row, and the row applies only while the environment names no server. Rows imported by earlier releases carry no mark and keep winning over the environment. A save of a section writes an ordinary row.
- Without the key, the file is used in memory for the life of the process and nothing is stored. The same environment rule applies, and saves still need the key.

## What the service passes

| Option | Content |
| --- | --- |
| `authorize`, `audit`, `csrf` | As for the other admin routes |
| `store.environment()` | `{ version?, dbBackend, postgres, redis, s3 }` from the environment; leave a section out when the service has none |
| `store.saved()` | Optional: the environment with the saved values over it |
| `store.save(patch)` | Optional: keeps the changed sections (complete, secrets resolved). Without it the settings are locked and only the configured connection can be tested. `createDbInfraStore` gives all three |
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

These routes persist settings through the configured database, which may be SQLite even in production, and have no write path to `bootstrap.json` (`saveBootstrapConfig` is removed). No volume is required. An optional deployment mount at `${DATA_DIR}/data` keeps SQLite and local blobs across container replacement; without one, local files are ephemeral.

## Steps

1. Replace the service's handler with `createInfraSettingsRoutes({ authorize, audit, csrf, store, database })`.
2. Delete its validation, masking, secret checks and connection tests.
3. Keep `environment` and pass `createDbInfraStore`; drop the service's own `saved`, `save` and calls to `saveBootstrapConfig`. A service that saved values elsewhere moves them into the database once.

## How to go back

Pass `getConfig`, `saveConfig`, `healthCheck` and `testTarget` instead of `store`. The database rules above still apply.
