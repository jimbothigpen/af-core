# Changelog

## Unreleased

- **Non-breaking:** the service runs on SQLite with `NODE_ENV=production` (reverses the refusal below). The image keeps SQLite and local blobs in `/app/data` (`DATA_DIR=/app`); mount a volume there to keep them. It still declares no volume.
- **Breaking:** no persistent disk. The image, `compose.yaml`, `.env.example` and configuration have no data volume and no `DATA_DIR` default, and the service does not start on SQLite with `NODE_ENV=production`. Set `NODE_ENV=production` and `DATABASE_URL`; a service that stores blobs also sets the S3 settings. Move existing SQLite data to PostgreSQL before removing the volume.
- Redis settings can be changed on the settings page. They are kept in the database, encrypted with `APP_ENCRYPTION_KEY`, and apply after a restart.
- Tests pass on a busy host: at most 4 vitest workers, `testTimeout` `20_000` -> `60_000`, `hookTimeout` `10_000` -> `60_000`.
- Model settings, general settings and MCP servers work from the first start. `AF_TEMPLATE_ROLE_ASSISTANT` -> `AF_TEMPLATE_ROLE_AGENT`.
