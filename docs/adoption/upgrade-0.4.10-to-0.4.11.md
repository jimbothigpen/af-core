# Upgrade from 0.4.10 to 0.4.11

What a service changes. Full list: `code/CHANGELOG.md`. Bump `@agent-fabric/core`, `@agent-fabric/models` and `@agent-fabric/verify` together.

## Non-breaking

- **Mark sign-in settings `adminOnly: true` (`core-1010`).** Fields in `defineSettings` accept `adminOnly?: boolean`. Mark sign-in settings (who may sign in, who is admin) with `adminOnly: true` before passing `service` to `createSettingsRoutes`. Changing or removing an `adminOnly` setting requires the `admin` role, `*`, or `<service>:admin`; a caller with only `<service>:config:write` receives `403` (`forbidden`) and nothing in the `PATCH` request is saved.
