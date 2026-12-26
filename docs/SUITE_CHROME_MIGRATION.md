# Suite Chrome Migration Guide (`SuiteShell`, `@agent-fabric/core` 0.2.0 and later)

Every Agent Fabric service shares locked application chrome (`SuiteShell`) and token-backed content primitives from `@agent-fabric/core/ui`. Free layout slots on `AppShell` (`header`, `sidebarHeader`, `sidebarFooter`, `topbar`) were replaced by declarative data props in `@agent-fabric/core` 0.2.0.

This guide has moved to [docs/adoption/interface.md](./adoption/interface.md), which covers:

- [Page Frame](./adoption/interface.md#1-page-frame) (`SuiteShell`, `useSuiteSession`, `PageLayout`, `PageHeader`, `Section`, `Card`, `RequestState`, `SplitWorkspace`, `AssistantChat`, `GenerativeWidgetView`)
- [Theme](./adoption/interface.md#2-theme) (`ThemeProvider`, `useTheme`, `ThemeToggleButton`, `@agent-fabric/core/styles.css`, `afPreset`)
- [Settings Page and Its Panels](./adoption/interface.md#3-settings-page-and-its-panels) (`SettingsPage`, `AuthenticationSection`, `LocalUsersPanel`, `ApiKeysPanel`, `AuditPanel`, `ProvidersPanel`, `FieldRenderer`, `McpServersPanel`, `ModelRolesPanel`, `ConfigAssistantPanel`)
- [Tables](./adoption/interface.md#4-tables) (`DataTable`, `Toolbar`, `EmptyState`, `StatusPill`, `ConfirmDialog`)
- [Sign-in Page](./adoption/interface.md#5-sign-in-page) (`AuthGate`, `useSession`, `LoginScreen`, `userLabel`)
- [Template (`code/template`)](./adoption/interface.md#6-template-codetemplate)
- [`af-verify`](./adoption/interface.md#7-af-verify) (`--checks ui`, `--strict-ui-tokens`, `af-verify gallery`)
