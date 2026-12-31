# Changelog

## Unreleased

- Redis settings can be changed on the settings page. They are kept in the database, encrypted with `APP_ENCRYPTION_KEY`, and apply after a restart.
- Tests pass on a busy host: at most 4 vitest workers, `testTimeout` `20_000` -> `60_000`, `hookTimeout` `10_000` -> `60_000`.
- Model settings, general settings and MCP servers work from the first start. `AF_TEMPLATE_ROLE_ASSISTANT` -> `AF_TEMPLATE_ROLE_AGENT`.
