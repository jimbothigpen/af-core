# Interface Adoption Guide (`@agent-fabric/core/ui`, `af-template`, `af-verify`)

This guide shows how to move a service's pages, theme, settings, tables, sign-in flow, and verification checks onto the shared `@agent-fabric/core` UI primitives and `af-template` conventions.

All symbol names, props, and defaults below match `main` of `af-core` (`@agent-fabric/core` 0.4.3, `@agent-fabric/verify` 0.4.3, `af-template` 0.2.1).

---

## Overview

A service supplies only: its name, icon, version, menu entries, and the session. Everything else comes from core:

- Page frame, content width, and margins (`ServiceShell`, `wide?: boolean` for tables and boards).
- Theme, font, and colours (`ServiceDocument`, `serviceTailwindConfig`, `@agent-fabric/core/styles.css`).
- Settings order and sections (`standardSettingsSections`).
- Sign-out, user label, and sidebar collapse state (stored in the browser).
- Metadata and browser theme colour (`serviceMetadata`, `serviceViewport`).

`af-verify --strict-ui` and `af-verify --checks shell` fail the build when a service departs from this. Sections 8 and 9 cover the `0.4.2` pieces; sections 1-7 describe the older `SuiteShell` path.

---

## 1. Page Frame

### Old pattern

Services rendered `<AppShell>` with free layout slots (`sidebarHeader`, `sidebarFooter`, `topbar`, `header`), imported `Sidebar` directly, or built custom `AppChrome` wrappers with raw Tailwind colors (`bg-white`, `bg-gray-900`, `text-slate-600`).

```text
// Old pattern (removed slots on AppShell):
// <AppShell
//   items={NAV}
//   activeId="home"
//   sidebarHeader={<div>af-example v0.1.0</div>}
//   header="Example Service"
//   topbar={<ThemeToggleButton />}
//   sidebarFooter={<span>Custom footer</span>}
// >
//   {children}
// </AppShell>
```

### Core replacement

Replace `AppShell` with `<SuiteShell>` (and `useSuiteSession` when hydrating session state on the client). Compose page content with `PageLayout`, `PageHeader`, `Section`, `Card`, `RequestState`, `SplitWorkspace`, `AssistantChat`, and `GenerativeWidgetView`.

```tsx
'use client';

import type { ReactNode } from 'react';
import {
  Card,
  PageHeader,
  PageLayout,
  RequestState,
  Section,
  SuiteShell,
  useSuiteSession,
  type NavItem,
} from '@agent-fabric/core/ui';

const NAV: readonly NavItem[] = [
  { id: 'home', label: 'Home', href: '/' },
  { id: 'assistant', label: 'Assistant', href: '/assistant' },
];

export function ServiceFrame({
  currentPath,
  children,
}: {
  currentPath: string;
  children: ReactNode;
}) {
  const { user } = useSuiteSession('/api/auth/session');

  return (
    <SuiteShell
      service={{ slug: 'af-example', name: 'af-example', version: '1.0.0' }}
      nav={NAV}
      currentPath={currentPath}
      user={user}
    >
      {children}
    </SuiteShell>
  );
}

export function ServiceOverviewPage({
  loading,
  error,
  onRetry,
}: {
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  return (
    <PageLayout assistantPanel={<p className="text-sm">Assistant panel</p>}>
      <PageHeader title="Overview" description="Workspace status and recent activity." />
      <Section title="Status">
        <Card title="Runtime">
          <RequestState loading={loading} error={error} onRetry={onRetry}>
            <p className="text-sm">Service is healthy.</p>
          </RequestState>
        </Card>
      </Section>
    </PageLayout>
  );
}
```

For split chat + generated widget workspaces, use `SplitWorkspace`, `AssistantChat`, and `GenerativeWidgetView`:

```tsx
'use client';

import { useState } from 'react';
import type { AgentEvent } from '@agent-fabric/core/agent';
import {
  AssistantChat,
  GenerativeWidgetView,
  SplitWorkspace,
  createGenerativeWidgetRegistry,
  parseGenerativeWidgets,
  type ParsedGenerativeWidget,
} from '@agent-fabric/core/ui';

export function AssistantWorkspace({
  stream,
}: {
  stream: (input: string, options?: { signal?: AbortSignal }) => AsyncIterable<AgentEvent>;
}) {
  const [widgets, setWidgets] = useState<ParsedGenerativeWidget[]>([]);
  const registry = createGenerativeWidgetRegistry();

  return (
    <SplitWorkspace
      chatLabel="Assistant"
      canvasLabel="Generated workspace"
      chat={
        <AssistantChat
          title="Assistant"
          stream={stream}
          onEvent={(event) => {
            if (event.type === 'tool_call' && event.name === 'render_widgets') {
              const args = event.arguments as { widgets?: unknown } | null;
              const next = parseGenerativeWidgets(args?.widgets);
              if (next.length > 0) setWidgets(next);
            }
          }}
        />
      }
      canvas={
        <div className="space-y-3">
          {widgets.map((widget, index) => (
            <GenerativeWidgetView
              key={widget.id ?? `${widget.kind}-${index}`}
              widget={widget}
              registry={registry}
            />
          ))}
        </div>
      }
    />
  );
}
```

### Settings and defaults

`SuiteShell` (`SuiteShellProps`):
- `service`: `{ slug, name, version?, build?, icon? }` (required). Resolves the SVG icon via `createIconSvg(service.slug, { size: 28 })` unless `service.icon` is provided.
- `nav`: `readonly NavItem[]` (required). Any item with `id === 'settings'` or `href === '/settings'` (or matching `settingsHref`) is filtered out because `SuiteShell` owns the Settings link in the footer.
- `activeId`: `string | undefined` (optional; when omitted, longest-prefix matches `currentPath` or `window.location.pathname`).
- `currentPath`: `string | undefined` (optional).
- `user`: `SuiteUser | null` (required; `{ label: string; role?: string }`).
- `logoutUrl`: defaults to `'/api/auth/logout'` (POST with `credentials: 'same-origin'`).
- `onLogout` / `onLogoutComplete`: optional callbacks; default reloads the page on `res.ok`.
- `settingsHref`: defaults to `'/settings'`; pass `null` to omit.
- `onOpenSettings`: optional callback overriding the `settingsHref` link.
- `healthUrl`: defaults to `'/api/health'`; pass `null` to disable polling.
- `health`: optional pre-loaded `{ version?: string; build?: string }`; skips fetching `healthUrl` when provided.
- `defaultCollapsed`: defaults to `false` (desktop sidebar width `240px`, collapsed `72px`).

`useSuiteSession(endpoint = '/api/auth/session')`:
- Returns `{ user, loading, error, refresh }`.

`PageLayout` (`PageLayoutProps`):
- `assistantLabel`: defaults to `'Assistant'`. Renders `max-w-7xl` container with an optional `lg:w-96` right-hand `assistantPanel`.

### What changes for users

- Every service displays the same brand block (canonical SVG icon, service name, version/build), collapsible desktop sidebar (`240px` / `72px`), mobile bottom navigation, user pill with optional role badge, single Settings link, theme toggle, and Sign out button when `user !== null`.
- Duplicate `Settings` links in `nav` are automatically removed so Settings only appears once in the footer.
- Assistant-generated forms (`GenerativeWidgetView` / `parseGenerativeWidgets`) do not allow `password` fields—forms containing them are refused with `"Field type password is not allowed."`, and every built-in form displays `"This form was made by the assistant. Do not enter passwords or keys."`.

### How to go back

- `AppShell`, `Sidebar`, and `MobileNav` remain exported from `@agent-fabric/core/ui` if a service must temporarily revert to custom slots, though `af-verify --checks ui` will fail until `<SuiteShell` is restored in `layout.tsx`.

---

## 2. Theme

### Old pattern

Services managed `document.documentElement.classList` and `localStorage` manually or hardcoded Tailwind palette classes (`bg-white`, `dark:bg-slate-900`) without the shared preset.

### Core replacement

Wrap the root HTML body in `<ThemeProvider>` and import `@agent-fabric/core/styles.css` in `globals.css` alongside `afPreset` from `@agent-fabric/core/tailwind` in `tailwind.config.mjs`. Read or mutate theme state with `useTheme()`, and render `ThemeToggleButton` (already included in `SuiteShell`'s footer).

```tsx
'use client';

import type { ReactNode } from 'react';
import { ThemeProvider, ThemeToggleButton, useTheme } from '@agent-fabric/core/ui';

export function ThemedApp({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider defaultMode="system" darkMode="data-attribute" persist>
      {children}
    </ThemeProvider>
  );
}

export function ThemeStatus() {
  const { mode, resolved, setMode } = useTheme();
  return (
    <div className="flex items-center gap-2 text-sm text-af-dark-primary dark:text-af-light-primary">
      <span>
        Mode: {mode} (resolved: {resolved})
      </span>
      <ThemeToggleButton />
      <button type="button" onClick={() => setMode('system')}>
        Reset to system
      </button>
    </div>
  );
}
```

### Settings and defaults

`ThemeProvider` (`ThemeProviderProps`):
- `defaultMode`: `'light' | 'dark' | 'system'` — defaults to `'system'`.
- `darkMode`: `'class' | 'data-attribute'` — defaults to `'data-attribute'` (writes `data-theme="light" | "dark"` on `<html>`; `'class'` also toggles the `.dark` class).
- `persist`: `boolean` — defaults to `true` (persists under `localStorage` key `'af-theme'` when storage is available). `ThemeProvider` catches exceptions from the `localStorage` getter, `getItem`, and `setItem`: read failures fall back to `defaultMode`, and theme switching continues in memory when browser storage is blocked.

`ThemeToggleButton` (`ThemeToggleButtonProps`):
- `label`: defaults to `'Toggle theme'`.

`afPreset` (`@agent-fabric/core/tailwind`):
- Configures `af-*` color tokens (`af-light-*`, `af-dark-*`, `af-accent-*`, `af-status-*`), `rounded-af`, and `font-sans`.
- Pair with `darkMode: ['class', '[data-theme="dark"]']` in `tailwind.config.mjs`.

### Buttons

- Filled primary and sign-in buttons use `bg-af-accent-filled` (`#0369a1`) and filled danger buttons use `bg-af-status-danger` (`#b91c1c`) to meet `>= 4.5:1` WCAG AA contrast with white text in both light and dark themes (including hover).
- The `af-accent-*` ramp and `status.error` remain unchanged for links, borders, and icons.
- Rebuild Tailwind CSS in consuming services after updating `@agent-fabric/core` so the new utility classes are included.

### What changes for users

- Theme preference (`light`, `dark`, `system`) is SSR-safe (no hydration mismatch), persists across reloads via `localStorage` (`af-theme`) when available, and tracks OS `prefers-color-scheme` changes when set to `system`. Blocked storage does not prevent rendering or theme switching; in-memory changes may be lost on reload.

### How to go back

- Remove `<ThemeProvider>` and manage `data-theme` / `.dark` in a custom client provider if needed; `useTheme()` will throw if called outside `<ThemeProvider>`.

---

## 3. Settings Page and Its Panels

### Old pattern

Services rendered modal settings dialogs or hand-rolled `/settings` pages with custom tabs, user tables, API key forms, and provider forms.

### Core replacement

Use `<SettingsPage>` and compose the shared panels exported by `@agent-fabric/core/ui`:
- `AuthenticationSection` and `LocalUsersPanel`
- `ApiKeysPanel`
- `AuditPanel`
- `AgentsPanel` (and `AssistantPage` for `/assistant`)
- `ProvidersPanel` and `FieldRenderer`
- `McpServersPanel`
- `ModelRolesPanel`

Import `defineSettings` from `@agent-fabric/core/config/schema` (not `@agent-fabric/core/config`) so one schema file works for both server and browser without pulling Node built-ins into client bundles.

```tsx
'use client';

import { useMemo } from 'react';
import { defineSettings } from '@agent-fabric/core/config/schema';
import {
  ApiKeysPanel,
  AuditPanel,
  AuthenticationSection,
  AgentsPanel,
  FieldRenderer,
  McpServersPanel,
  ModelRolesPanel,
  ProvidersPanel,
  SettingsPage,
  auditApi,
  type McpServersApi,
  type ModelRolesApi,
  type ProvidersPanelApi,
  type SettingsSection,
} from '@agent-fabric/core/ui';

const customSchema = defineSettings({
  endpoint: { type: 'string', default: 'https://example.invalid', description: 'Upstream URL' },
});

export function FullSettingsExample({
  isAdmin,
  localEnabled,
  oidcEnabled,
  userId,
  values,
  onSave,
  providersApi,
  mcpApi,
  modelRolesApi,
}: {
  isAdmin: boolean;
  localEnabled: boolean;
  oidcEnabled: boolean;
  userId?: string;
  values: Record<string, unknown>;
  onSave: (values: Record<string, unknown>) => void | Promise<void>;
  providersApi: ProvidersPanelApi;
  mcpApi: McpServersApi;
  modelRolesApi: ModelRolesApi;
}) {
  const audit = useMemo(() => auditApi('/api/audit'), []);
  const sections: SettingsSection[] = [
    {
      id: 'auth',
      title: 'Sign-in',
      render: () => (
        <AuthenticationSection
          localEnabled={localEnabled}
          oidcEnabled={oidcEnabled}
          isAdmin={isAdmin}
          currentUserId={userId}
        />
      ),
    },
    {
      id: 'api-keys',
      title: 'API Keys',
      render: () => <ApiKeysPanel canManageAll={isAdmin} />,
    },
    {
      id: 'providers',
      title: 'Providers',
      render: () => (
        <ProvidersPanel
          api={providersApi}
          types={[{ key: 'openai', name: 'OpenAI', fields: customSchema }]}
        />
      ),
    },
    {
      id: 'model-roles',
      title: 'Model Roles',
      render: () => (
        <ModelRolesPanel
          api={modelRolesApi}
          categoryLabels={{ chat: 'Chat', embedding: 'Embeddings' }}
        />
      ),
    },
    {
      id: 'mcp-servers',
      title: 'MCP Servers',
      render: () => <McpServersPanel api={mcpApi} isAdmin={isAdmin} />,
    },
    {
      id: 'service-config',
      title: 'Service Config',
      render: () => <FieldRenderer schema={customSchema} values={values} onSave={onSave} />,
    },
    ...(isAdmin
      ? [
          {
            id: 'audit',
            title: 'Audit Log',
            render: () => <AuditPanel api={audit} />,
          },
        ]
      : []),
    {
      id: 'agents',
      title: 'Agents',
      render: () => <AgentsPanel />,
    },
  ];

  return <SettingsPage title="Settings" sections={sections} />;
}
```

### Settings and defaults

- `SettingsPage` (`SettingsPageProps`):
  - `title`: defaults to `'Settings'`.
  - `queryParam`: defaults to `'section'` (`?section=<id>` URL query parameter).
  - `emptyTitle`: defaults to `'No settings available'`.
  - `sections[i].canEdit`: defaults to `true`; when `false`, wraps the panel in a disabled `<fieldset>` and displays `lockedReason` (default `'This section is read-only.'`). `canEdit` is for read-only; leaving the section out (e.g. `...(isAdmin ? [...] : [])`) is for no access so the panel does not mount or call `/api/audit`.
- `AuthenticationSection` (`AuthenticationSectionProps`):
  - `loginHref`: defaults to `'/login'`.
  - `canChangeOwnPassword`: suppressed automatically when `authMethod` is non-`'local'`; otherwise defaults to `Boolean(currentUserId)`.
  - Already renders `LocalUsersPanel` inside it; use `LocalUsersPanel` alone only without `AuthenticationSection`.
- `LocalUsersPanel` (`LocalUsersPanelProps`):
  - `baseUrl`: defaults to `'/api/auth/local-users'`.
  - `minPasswordLength`: defaults to `8`.
  - Renders `null` when `localEnabled === false`.
- `ApiKeysPanel` (`ApiKeysPanelProps`):
  - `api`: defaults to `apiKeysApi` (`'/api/keys'`).
- `AuditPanel` (`AuditPanelProps`):
  - `api`: required (`auditApi(baseUrl = '/api/audit')` provides the default `GET` client).
- `ProvidersPanel` (`ProvidersPanelProps`):
  - `api`: required (`ProvidersPanelApi`), `types`: required (`readonly ProviderTypeDefinition[]`).
- `FieldRenderer` (`FieldRendererProps`):
  - Renders `SettingsSchema` fields (`string`, `number`, `int`, `boolean`, `choice`, `secret`, `json`, `document`) with optional `fieldOptions` overrides and `onSave`/`onTest`.
- `McpServersPanel` (`McpServersPanelProps`):
  - `api`: required (`McpServersApi`), `isAdmin`: required (`boolean`).
- `ModelRolesPanel` (`ModelRolesPanelProps`):
  - `api`: required (`ModelRolesApi`), `categoryLabels`: required (`Readonly<Record<string, string>>`).
- `AgentsPanel` (`AgentsPanelProps`):
  - optional `api` (`AgentsApi`, default `/api/agents`), `modelsHref`.
- `AssistantPage` (`AssistantPageProps`):
  - optional `basePath` (default `/api/assistant`), `sessionUrl`, `modelsHref`.

### What changes for users

- Settings opens on `/settings` instead of a modal dialog, supports deep-linking via `?section=<id>` and browser back/forward navigation, and disables read-only sections consistently.
- Every service shares identical user management, API key creation (`SecretOnceDialog`), audit filtering, provider/model-role editing, MCP server configuration, and agent settings; admins change settings by conversation on the Assistant page, one proposal card at a time.
- A proposal of the assistant answers `409 Conflict` if a target setting changed since it was made, and expires after 15 minutes.
- MCP server settings (`McpServersPanel`) separate **All tools** from **Only selected tools**; choosing **Only selected tools** requires at least one ticked tool before saving (preventing accidental permission widening), while an empty `allowedTools` list in storage still means all tools.

### How to go back

- `SettingsPage` is the only supported settings surface in `0.4.0` (`SettingsDialogue` and `defaultSettingsTabs` were removed).

---

## 4. Tables

### Old pattern

Services rendered raw `<table>` elements with custom sorting state, ad-hoc filter bars, inline loading text, and raw Tailwind border/color classes.

### Core replacement

Use `DataTable`, `Toolbar`, `EmptyState`, `StatusPill`, and `ConfirmDialog` (built on `Dialog` / `SecretOnceDialog`).

```tsx
'use client';

import { useState } from 'react';
import {
  Button,
  ConfirmDialog,
  DataTable,
  EmptyState,
  StatusPill,
  Toolbar,
  type DataTableColumn,
} from '@agent-fabric/core/ui';

interface JobRow {
  id: string;
  name: string;
  status: 'success' | 'warning' | 'error' | 'info';
}

export function JobsTable({
  rows,
  loading,
  onDelete,
}: {
  rows: readonly JobRow[];
  loading?: boolean;
  onDelete: (id: string) => void;
}) {
  const [target, setTarget] = useState<JobRow | null>(null);

  const columns: readonly DataTableColumn<JobRow>[] = [
    { key: 'name', header: 'Name', sortable: true },
    {
      key: 'status',
      header: 'Status',
      sortable: true,
      render: (row) => <StatusPill status={row.status}>{row.status}</StatusPill>,
    },
    {
      key: 'actions',
      header: 'Actions',
      render: (row) => (
        <Button size="sm" variant="danger" onClick={() => setTarget(row)}>
          Delete
        </Button>
      ),
    },
  ];

  if (!loading && rows.length === 0) {
    return <EmptyState title="No jobs" description="Create a job to see results here." />;
  }

  return (
    <div className="space-y-3">
      <Toolbar actions={<span className="text-xs">{rows.length} total</span>}>
        <span className="text-sm font-medium">Jobs</span>
      </Toolbar>
      <DataTable
        columns={columns}
        rows={rows}
        loading={loading}
        defaultSort={{ key: 'name', direction: 'asc' }}
        getRowKey={(row) => row.id}
      />
      <ConfirmDialog
        open={target !== null}
        title="Delete job?"
        destructive
        onCancel={() => setTarget(null)}
        onConfirm={() => {
          if (target) onDelete(target.id);
          setTarget(null);
        }}
      >
        This action cannot be undone.
      </ConfirmDialog>
    </div>
  );
}
```

### Settings and defaults

`DataTable` (`DataTableProps<T>`):
- `emptyMessage`: defaults to `'No data available.'`.
- `loading`: defaults to `false` (renders a `Loading…` row with `aria-busy="true"`).
- `defaultSort` / `sort` / `onSortChange`: supports both uncontrolled (`defaultSort`) and controlled (`sort` + `onSortChange`) sorting.

`StatusPill` (`StatusPillProps`):
- `status`: `'success' | 'warning' | 'error' | 'info'`.
- `dot`: defaults to `true`.

`ConfirmDialog` (`ConfirmDialogProps`):
- `confirmLabel`: defaults to `'Confirm'`.
- `cancelLabel`: defaults to `'Cancel'`.
- `destructive`: defaults to `false`.
- `busy`: defaults to `false`.

### What changes for users

- Tables gain consistent header sorting (`aria-sort`), keyboard-accessible sort buttons, token-backed hover/border styling, uniform empty/loading states, and standardized confirmation modals.

### How to go back

- Replace `<DataTable>` with a native `<table>` using `af-*` tokens if a table requires custom row spanning or virtualization not yet supported by `DataTable`.

---

## 5. Sign-in Page

### Old pattern

Services wrote custom `/login` forms, manually parsed `return_to` query parameters (risking open redirects), and implemented ad-hoc client-side session checks that flashed protected content before redirecting.

### Core replacement

On `/login`, render `<LoginPage service localEnabled oidcEnabled errorCode>` when the service uses the core routes (`/api/auth/login`, `/api/auth/oidc/login`); it needs no view of its own. Use `LoginScreen` directly only for other sign-in routes.

Wrap protected pages in `<AuthGate>` (reading session/capabilities via `useSession()`), and render `<LoginScreen>` on `/login`. `LoginScreen` sanitizes `returnTo` with `safeReturnPath` and collapses the local admin form behind a disclosure when OIDC is enabled. Use `userLabel()` to format user display names consistently.

```tsx
'use client';

import { useState } from 'react';
import { AuthGate, LoginScreen, useSession, userLabel } from '@agent-fabric/core/ui';

export function ProtectedContent() {
  const { user } = useSession();
  const display = user ? userLabel(user) : 'Guest';
  return <p className="text-sm">Signed in as {display}</p>;
}

export function ProtectedPage() {
  return (
    <AuthGate loginPath="/login">
      <ProtectedContent />
    </AuthGate>
  );
}

export function ServiceLoginPage({
  oidcEnabled,
  localEnabled,
}: {
  oidcEnabled: boolean;
  localEnabled: boolean;
}) {
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  return (
    <LoginScreen
      service="af-example"
      oidcEnabled={oidcEnabled}
      localEnabled={localEnabled}
      error={error}
      busy={busy}
      onOidcLogin={(returnTo) => {
        window.location.assign(`/api/auth/oidc/login?return_to=${encodeURIComponent(returnTo)}`);
      }}
      onLocalLogin={async ({ username, password, returnTo }) => {
        setBusy(true);
        setError(undefined);
        try {
          const res = await fetch('/api/auth/login', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username, password }),
          });
          if (!res.ok) {
            setError(`Sign-in failed (${res.status})`);
            return;
          }
          window.location.assign(returnTo);
        } catch {
          setError('Could not reach the server. Try again.');
        } finally {
          setBusy(false);
        }
      }}
    />
  );
}
```

### Settings and defaults

`AuthGate` (`AuthGateProps`):
- `sessionUrl`: defaults to `'/api/auth/session'`.
- `capabilitiesUrl`: defaults to `'/api/auth/capabilities'`.
- `loginPath`: defaults to `'/login'`.
- `sessionTimeoutMs`: defaults to `10_000`.
- `onRedirect`: defaults to `window.location.assign`.

`LoginScreen` (`LoginScreenProps`):
- `oidcEnabled`: defaults to `false`.
- `localEnabled`: defaults to `Boolean(onLocalLogin)`.
- `oidcLabel`: defaults to `'Sign in with SSO'`.
- `busy`: defaults to `false`.
- `returnTo`: defaults to the `return_to` query parameter sanitized via `safeReturnPath`.

### What changes for users

- Protected pages never flash before redirecting to `/login?return_to=...`, and network errors show a retryable error state instead of an infinite redirect loop.
- When OIDC is enabled, SSO is the primary action and the local admin form is tucked under `Local admin sign in` (auto-expanding on error).

### How to go back

- Replace `<AuthGate>` with a server-side `redirect('/login')` in Next.js server components or replace `<LoginScreen>` with a custom form while keeping `safeReturnPath` from `@agent-fabric/core/auth`.

---

## 6. Template (`code/template`)

### Old pattern

Services copied older layouts from `af-template` that had `AppShell`, a duplicate `Settings` item in `NAV`, modal settings dialogs, or custom CSS variables in `globals.css`.

### Core replacement

Follow the reference structure in `code/template/`:
- `src/app/globals.css`: `@import '@agent-fabric/core/styles.css';` plus Tailwind directives.
- `tailwind.config.mjs`: `presets: [afPreset]` and `darkMode: ['class', '[data-theme="dark"]']`.
- `src/components/TemplateShell.tsx`: client wrapper passing `usePathname()` as `currentPath` and `settingsHref="/settings"` to `<SuiteShell>`.
- `src/app/layout.tsx`: server layout reading `getCurrentPublicUser(cookieStore)` → `toSuiteUser(...)`, wrapping `<TemplateShell>` inside `<ThemeProvider>`. `NAV` contains only service routes (no `settings` entry).
- `src/components/settings-panel.tsx` and `src/app/settings/page.tsx`: `<AuthGate>` wrapping `<SettingsPanel>` (`SettingsPage` with `AuthenticationSection`, `ApiKeysPanel`, admin-only `AuditPanel`); `src/app/assistant/page.tsx` with `AssistantPage`, served by `src/lib/assistant.ts`.
- `src/app/login/page.tsx`: `<LoginPage>` from `@agent-fabric/core/ui`; `src/app/api/auth/oidc/{login,callback}/route.ts`: one-line adapters over `createOidcRoutes`.
- `src/app/assistant/page.tsx`: `<AuthGate>` wrapping `<SplitWorkspace>` + `<AssistantChat>` + `<GenerativeWidgetView>`.

```tsx
// Minimal template shell wrapper (mirrors code/template/src/components/TemplateShell.tsx)
'use client';

import type { ReactNode } from 'react';
import { SuiteShell, type NavItem, type SuiteServiceMeta, type SuiteUser } from '@agent-fabric/core/ui';

export function ServiceShell({
  service,
  nav,
  currentPath,
  user,
  children,
}: {
  service: SuiteServiceMeta;
  nav: readonly NavItem[];
  currentPath: string;
  user: SuiteUser | null;
  children: ReactNode;
}) {
  return (
    <SuiteShell
      service={service}
      nav={nav}
      currentPath={currentPath}
      settingsHref="/settings"
      user={user}
    >
      {children}
    </SuiteShell>
  );
}
```

### Settings and defaults

- `af-template` runs on Next.js 16 (`dynamic = 'force-dynamic'` on SSR pages) with `ThemeProvider` defaults (`defaultMode="system"`, `darkMode="data-attribute"`, `persist={true}`) and `SuiteShell` defaults (`settingsHref="/settings"`, `healthUrl="/api/health"`, `logoutUrl="/api/auth/logout"`).
- `src/app/states/page.tsx` is gated behind `AF_STATES_PAGE=true` (or `ENABLE_STATES_PAGE=true`) and returns `notFound()` otherwise.

### What changes for users

- New services scaffolded from `code/template` start with full Suite Chrome, `/settings` deep-linking, `/login` OIDC + local admin support, and `/assistant` split workspace out of the box.

### How to go back

- Existing services do not need to adopt every template route at once; adopt `globals.css`, `tailwind.config.mjs`, and `SuiteShell` in `layout.tsx` first, then migrate `/login` and `/settings`.

---

## 7. `af-verify`

### Old pattern

Services ran `tsc`, `eslint`, `test`, and `build` manually without checking Suite Chrome compliance, raw Tailwind token usage, or visual regression screenshots across themes/viewports.

### Core replacement

Run `af-verify` with `--checks ui` (or `--only ui`), optionally adding `--strict-ui-tokens`, and capture visual galleries with `af-verify gallery` (or `buildGalleryHtml` / `captureSuiteGallery` from `@agent-fabric/verify`).

```bash
# Run standard gate plus Suite Chrome UI check
af-verify --checks ui .

# Run only the UI check
af-verify --only ui .

# Fail on raw Tailwind color classes or arbitrary sizes
af-verify --only ui --strict-ui-tokens .

# Capture 1440px and 390px light/dark gallery screenshots
af-verify gallery --url http://127.0.0.1:3000 --out gallery
```

For programmatic gallery generation inside `af-core`, `packages/verify/src/gallery.ts` exports `buildGalleryHtml(entries, options)` and `captureSuiteGallery(options)` (which lazily imports `playwright`).

### Settings and defaults

`af-verify` (`parseArgs` / `uiCheck`):
- Default checks: `tsc`, `eslint`, `test`, `build`, `scrub`, `tool-prefix`, `supplied` (own font load, own version source, unequal `@agent-fabric/*` versions), `ui` (`--strict-ui`, `--strict-ui-tokens`), `contract` (`--strict-contract`), `repo` (`--strict-repo`), `http` (when `--url` is given), `mcp-events` (when `--url` is given).
- Opt-in checks (`OPT_IN_CHECK_NAMES`): `adapters`, `shell`, `alignment`, `db`, `walk` (enabled via `--checks <name>` or `--only <name>`).
- `--strict-ui`, `--strict-ui-tokens`, `--strict-adapters`, `--strict-repo`, and `--strict-contract` all default to `true`; list explicit exceptions in `af-verify.json` or pass `--skip <name>`.
- `--timeout`: defaults to `600` seconds per check.
- `uiCheck` always fails if `src/app/layout.tsx` (or `app/layout.tsx`) does not render `<SuiteShell`, or if `src/app` / `src/components` imports `Sidebar` directly, passes `AppShell` free slots (`sidebarHeader`, `sidebarFooter`, `topbar`, `header`), or defines a custom `AppChrome` / `Sidebar`.

`af-verify gallery` (`captureSuiteGallery` / `runGalleryCommand`):
- `--out`: defaults to `'gallery'`.
- `--routes` (`DEFAULT_GALLERY_ROUTES`): defaults to `['/settings', '/assistant', '/users', '/states']`. On `af-template`, `/states` returns HTTP 404 unless `AF_STATES_PAGE=true` (or `ENABLE_STATES_PAGE=true`) is set on the service; pass `--routes` to omit `/states` when running without it.
- `--viewports` (`DEFAULT_GALLERY_VIEWPORTS`): defaults to `[1440, 390]`.
- `--themes` (`DEFAULT_GALLERY_THEMES`): defaults to `['light', 'dark']`.
- `waitUntil`: defaults to `'networkidle'` in `captureSuiteGallery`.

### What changes for users

- No runtime change for end users; CI and release gates catch missing `SuiteShell`, forbidden `AppShell` slots, and un-tokenized Tailwind classes before deployment.

### How to go back

- Pass `--skip ui` while finishing a migration, or list approved exceptions in `af-verify.json` under `ui.exceptions`.

---

## 8. Service Document, Shell, Metadata, Tailwind, and Settings (`0.4.2`)

### Core replacement

Root layout (server component):

```tsx
import { serviceMetadata, serviceViewport } from '@agent-fabric/core/icons';
import { ServiceDocument } from '@agent-fabric/core/next/document';
import '@agent-fabric/core/styles.css';

export const metadata = serviceMetadata('af-example', { description: 'Example service' });
export const viewport = serviceViewport();

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <ServiceDocument>{children}</ServiceDocument>;
}
```

- `ServiceDocument` (`@agent-fabric/core/next/document`, server-safe) renders `<html lang="en">`, `<body className="font-sans">`, and a `ThemeProvider` (system theme, user choice persisted). The suite font, Montserrat, comes with `@agent-fabric/core/styles.css`; load no font in the service.
- `serviceMetadata(slug, { description? })` returns the Next.js `Metadata` (`title: { default: slug, template: '%s - <slug>' }`, `/icon.svg` and `/icons/icon-192.png` icons, `/manifest.json`). Sub-pages use `pageMetadata(pageName)` (e.g. `pageMetadata('Settings')`, `pageMetadata('Sign In')`) so Next.js renders `<Page> - <service>` while the start page renders `<service>`. `serviceViewport()` returns the suite `themeColor`.

Page chrome (render it from a server component; it runs in the browser):

```tsx
import { ServiceShell } from '@agent-fabric/core/next';

export function TicketsPage({ session }: { session: { authenticated: boolean; user: { name: string } } }) {
  return (
<ServiceShell
  service={{ slug: 'af-example', name: 'Example', build: '2026-12-27', commit: 'abc1234' }}
  nav={[
    { id: 'home', label: 'Home', href: '/', icon: 'home' },
    { id: 'tickets', label: 'Tickets', href: '/tickets', icon: 'list' },
  ]}
  session={session}
  wide
  title="Tickets"
>
  <p>Tickets</p>
</ServiceShell>
  );
}
```

- `nav` items are `{ id, label, href, icon }`, plus an optional `badge`; `icon` is required and must be a canonical name from `navIcons` (`NavIconName`, from `@agent-fabric/core/icons`).
- `badge` (`{ tone, label, count? }`, tone `neutral`, `active`, `success`, `warning` or `error`) shows a dot in that tone, with `count` beside it when above zero. The label is the badge's accessible name and part of the item's tooltip; with the sidebar collapsed the badge sits on the icon.
- `liveNav` (`{ url, intervalMs? }`, plain data) refreshes the items while a person is signed in: the shell fetches the same-origin `url` every `intervalMs` (default `5000`, at least `1000`), pauses while the page is hidden, and keeps the last good list when a request fails. The answer is `{ items }`; an item with a known `id` replaces the static one, a new `id` is added, and a static item the answer leaves out stays. Items with a missing field, or an `href` that is not a same-origin path or `#` link, are skipped, and an empty list changes nothing.
- `Assistant` is always placed last; `Settings` is added by the shell, so leave it out of `nav`.
- The canonical content frame is fixed; `wide?: boolean` only switches to the full-width frame for tables and boards. `title`, `description`, and `actions` render the canonical `PageHeader`.
- Render the shell from a server component and pass no `version`: core shows the version `/api/health` reports. A client component gets no version, and `af-verify` fails it.
- `build` and `commit` appear only in the brand tooltip and never as `unknown`; if missing they are left out.
- Sidebar collapse is stored in the browser (`af-suite-sidebar-collapsed`). The user label falls back through `userLabel` (name, user name, email, shortened id, then `Signed in`). `logoutUrl` defaults to `/api/auth/logout`.
- `ServiceShell` imports `ThemeProvider` from `@agent-fabric/core/ui` (external in the build), so it shares one theme context with `ServiceDocument`.

Tailwind (`tailwind.config.mjs`):

```js
import { serviceTailwindConfig } from '@agent-fabric/core/tailwind';

export default serviceTailwindConfig({ content: ['./content/**/*.mdx'] });
```

`serviceTailwindConfig({ content? })` applies `afPreset` (`light` and `dark` colour scales), `darkMode` on class or `data-theme="dark"`, content globs including `./src/**/*.{ts,tsx}` and core's built `ui` and `next` files, and `@tailwindcss/typography` when installed. `@agent-fabric/core/styles.css` also sets 16px inputs on mobile (no iOS zoom) and thin scrollbars.

Settings page:

```tsx
import { standardSettingsSections } from '@agent-fabric/core/ui';

const noSchedules = { exception: { reason: 'This service runs no agents.', approvedBy: 'operator, 2027-01-04' } };

const sections = standardSettingsSections({
  authentication: { unavailable: 'Managed by the identity provider.' },
  general: { unavailable: 'No settings yet.' },
  preferences: true,
  apiKeys: { unavailable: 'API keys are not enabled.' },
  providers: true,
  modelRoles: true,
  agents: noSchedules,
  mcpServers: true,
  infrastructure: true,
  audit: { unavailable: 'Audit log is not enabled for this service.' },
  own: [{ id: 'tickets', title: 'Tickets', render: () => <p>Ticket settings</p> }],
});
```

- Fixed ids, titles, and order: `general` (General), `auth` (Sign-in), `preferences` (Preferences), `api-keys` (API keys), `providers` (Providers), `models` (Models), `agents` (Agents), `mcp-servers` (MCP servers), `infrastructure` (Infrastructure), your `own` sections, then `audit` (Audit log).
- Every standard part is required: `authentication`, `general`, `preferences`, `apiKeys`, `providers`, `modelRoles`, `agents`, `mcpServers`, `infrastructure`, `audit`. A missing one is a type error and throws.
- To leave a section out, pass `{ exception: { reason, approvedBy } }` with an approved exception. `authentication` cannot be left out. `general` is also hidden when its schema has no keys.
- The assistant is not a settings section. `ServiceShell` adds the menu entry "Assistant" (`/assistant`) for admins; the service adds that page (`export default () => <AuthGate><AssistantPage /></AuthGate>`) and serves `createAssistantRoutes` at `/api/assistant` and `createAgentDefinitionRoutes` at `/api/agents` (see `code/template/src/lib/assistant.ts`).
- Pass `{ unavailable: 'reason' }` instead of props to keep the section visible but locked with that reason.
- `general`, `providers`, `models`, `agents`, `infrastructure`, and `audit` are admin-only: they appear only when `authentication.isAdmin` is `true`.

### What changes for users

- Every service has the same frame, width, theme, font, settings order, sign-out, and sidebar behaviour.

### How to go back

- Keep your own layout and `SuiteShell` (sections 1-2) only with `--skip ui` or approved `ui.exceptions` in `af-verify.json`, and do not enable `--checks shell`.

---

## 9. `af-verify` Strict UI and Shell Checks (`0.4.2`)

### `--strict-ui`

```bash
# Enforce the suite UI contract (rules 1-6 and 8-12)
af-verify --checks ui --strict-ui

# Also require approvedBy on every ui.exceptions entry
af-verify --checks ui --strict-ui --strict-adapters

# List unused core screens, settings sections, handlers, and helpers (never fails)
af-verify --checks ui --report-unused
```

- `--strict-ui` checks layout metadata, `ServiceShell`, `ServiceDocument`, `standardSettingsSections`, the client directive, raw HTML elements, Tailwind config, `globals.css`, page max width, unused exceptions, and core minor-version drift.
- Exceptions go in `af-verify.json` under `ui.exceptions`. With `--strict-adapters`, each entry needs a non-empty `approvedBy`.
- `--report-unused` only prints; it does not change the exit code.

### `--checks shell`

```bash
af-verify --checks shell --url http://localhost:3000 --cookie-file cookies.txt --shell-shot shots/
af-verify --only shell --url http://localhost:3000 --cookie-file cookies.txt
```

- Opens the running service in a browser and compares the computed styles of sidebar, content frame, and page title against the reference shipped with `af-template` (`SHELL_REFERENCE`), for each route, viewport, theme, and sidebar state.
- `--cookie-file <file>` supplies the signed-in session; `--shell-shot <dir>` saves screenshots.
- `af-verify shell-ref --url <base-url> [--cookie-file <file>] [--write]` captures a new reference from a running `af-template`; `--write` updates the reference in `packages/verify/src/shell.ts`. Use it only when the template shell changes on purpose.

## 10. Search Field and Contract Checks (`0.4.3`)

### `SearchField` and `useSearchParam` (`core-913`)

`SearchField` from `@agent-fabric/core/ui` is a debounced search input that keeps the text in the address bar. `onSearch(value, signal)` is called after `delayMs` (default `300`); the `signal` is aborted when the user types again, so a slow request never overwrites a newer one. `useSearchParam(queryParam)` reads the same parameter (default `q`, `null` for none) so a page or server list can follow it.

```tsx
import { SearchField, useSearchParam } from '@agent-fabric/core/ui';

export function UserSearch({ load }: { load(query: string, signal: AbortSignal): Promise<void> }) {
  const query = useSearchParam('q');
  return (
    <SearchField
      label="Search users"
      placeholder="Name or email"
      queryParam="q"
      delayMs={300}
      resultCount={query ? 10 : undefined}
      onSearch={(value, signal) => load(value, signal)}
    />
  );
}
```

- Props: `label` (required), `onSearch`, `value`, `placeholder`, `queryParam` (default `'q'`, `null` keeps the address unchanged), `delayMs`, `resultCount`.
- Back and forward buttons update the field.

#### The search word (`core-986`)

A list that can be searched takes the query parameter `q`: optional, at most 200 characters (`listContract.search`). A page address uses the same name, which is the default of `queryParam`; `onSearch` sends the text to the API as `q`. MCP tools keep `query`.

`af-verify --strict-contract --url <base-url>` reports a list operation in `/api/openapi.json` with a parameter `search`, `query`, `searchQuery`, `search_query` or `text` and no `q`. Rename the parameter to `q` in the route, its OpenAPI description and every caller. A list without a search is no finding.

### `af-verify --strict-contract` (`core-924`)

```bash
# Check settings names, error answers and, with --url, HTTP and MCP against core
af-verify --strict-contract --url http://localhost:3000

# Print the contract table: rule, kept, broken, excepted (implies --strict-contract)
af-verify --report --url http://localhost:3000
```

The check compares the service with `httpContract`, `errorCodes`, `mcpContract` and `coreEnv` (see [CONTRACT.md](../CONTRACT.md)). Use `--cookie-file` for authenticated addresses.

### `af-verify --alignment` (`core-926`)

```bash
# Answer every entry of core's capability catalogue
af-verify --alignment

# Also write the report as JSON
af-verify --alignment --report alignment.json
```

Every `catalogue` entry needs one answer: used (imported from core), own version (needs an approved exception), no place (a reason, and only for an id on core's reviewed allow-list), or same rules (Go and Python code). Answers live in `af-verify.json` under `alignment` (`noPlace`, `exceptions`, `sameRules`). The allow-list `noPlaceAllow` in `@agent-fabric/verify` is empty on purpose: every `af-` service has a place for every entry (chat, model lists, agents, A2A, reranker, speech, OCR), so a `noPlace` outside the allow-list fails and the way to leave an entry out is an approved `alignment.exceptions` entry. Do not put ids in the allow-list; the operator test is whether a service that conforms to af-core can perform the function. An entry that a newer core adds and that has no answer is an error. An entry with `includedIn` also counts as used when the service imports one of those exports: `db-pagination` is used by a service that mounts core's API key or audit routes. `webhook-delivery` also counts as used when the service calls `createMcpHandler` with `eventOptions.webhooks`, which core delivers; no `sendWebhook` import is needed.

When a service imports `createOidcHandlers`, `--alignment` also checks that it answers `/api/auth/oidc/login`, `/api/auth/oidc/callback`, and `/api/auth/oidc/logout` (as Next route files, a catch-all reaching `createOidcHandlers`, or in the source of its own start program `walk.start`). Missing routes fail unless an approved `oidc-sso` exception in `alignment.exceptions` (`reason`, `coreLacks`, `approvedBy`, `files`) covers the file(s) using `createOidcHandlers`.

Entries marked `everyService: true` (the model-settings capabilities: `settings-schema`, `settings-store`, `ai-roles`, `model-providers`, `model-catalogue`, `model-provider-routes`, `model-role-routes`, `model-specialists`, `models-rerank`, and `ui-settings-page`) apply to every Node service: `noPlace` is refused, and only an exception with `approvedBy` counts. Services without npm packages (Go, Python) are checked by the nine `/api/providers` and `/api/model-roles` HTTP addresses (`--strict-contract`) instead. `--only shell` with `--url` also checks that `/settings` has the `Providers` and `Models` sections.

Each entry of `alignment.exceptions` needs `id`, `reason`, `coreLacks`, `approvedBy` and `files`. An exception covers only the files it was approved for:

```json
{
  "alignment": {
    "exceptions": [
      {
        "id": "<catalogue id>",
        "reason": "why the service keeps its own version",
        "coreLacks": "what core would need",
        "approvedBy": "who and when",
        "files": ["src/proxy/*", "src/lib/socket.ts"]
      }
    ]
  }
}
```

- `files` lists paths relative to the service; `dir/*` means the files directly in `dir`, not in its subdirectories.
- An own version in any other file is still an error.
- A path without a finding is an error, so old exceptions disappear.
- For something that is not in the source (no finding names a file), use `"files": []`.

Names of the operating system (`PATH`, `HOME`, `USER`, `SHELL`, `LANG`, `LC_*`, `TZ`, `TMPDIR`, `TMP`, `TEMP`, `PWD`) count neither for `env-read` nor as untyped `process.env` access.

### How to go back

- Pass `--skip contract` if you are migrating incrementally (or list approved exceptions in `af-verify.json` under `contract.exceptions`); `--alignment` remains opt-in. Render the field with a plain `Input` if you do not want the address to change.
