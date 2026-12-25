# Suite Chrome Migration Guide (`SuiteShell`, `@agent-fabric/core` 0.2.0 and later)

Every Agent Fabric service shares locked application chrome (`SuiteShell`) and token-backed content primitives from `@agent-fabric/core/ui`. Free layout slots on `AppShell` (`header`, `sidebarHeader`, `sidebarFooter`, `topbar`) are deprecated and replaced by declarative data props.

## 1. Root Layout: `AppShell` slots → `SuiteShell` data props

### Before (`AppShell` with free layout slots)

```tsx
import { AppShell, ThemeProvider, ThemeToggleButton } from '@agent-fabric/core/ui';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <ThemeProvider>
          <AppShell
            items={NAV}
            activeId="home"
            sidebarHeader={<div>af-example v0.1.0</div>}
            header="Example Service"
            topbar={<ThemeToggleButton />}
            sidebarFooter={<span>Custom footer</span>}
          >
            {children}
          </AppShell>
        </ThemeProvider>
      </body>
    </html>
  );
}
```

### After (`SuiteShell` with locked data-only props)

```tsx
import { SuiteShell, ThemeProvider } from '@agent-fabric/core/ui';
import { config } from '@/lib/server';

const NAV = [
  { id: 'home', label: 'Home', href: '/' },
  { id: 'assistant', label: 'Assistant', href: '/assistant' },
];

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="font-sans">
        <ThemeProvider>
          <SuiteShell
            service={{
              slug: config.service,
              name: config.service,
              version: config.version,
            }}
            nav={NAV}
            activeId="home"
            user={null}
          >
            {children}
          </SuiteShell>
        </ThemeProvider>
      </body>
    </html>
  );
}
```

`SuiteShell` always renders in fixed order using `@agent-fabric/core` tokens:

1. **Brand block**: canonical suite SVG icon via `createIconSvg(service.slug)` (or custom `service.icon` glyph), `service.name`, and `v{service.version}`.
2. **Navigation**: desktop collapsible sidebar + mobile bottom `MobileNav` + collapse toggle (`collapsed` / `defaultCollapsed` / `onToggleSidebar`).
3. **Fixed footer**: user pill (`user.label` + optional `user.role` badge), optional Settings button/link (`onOpenSettings` / `settingsHref`), `ThemeToggleButton`, and Sign out button (always rendered whenever `user !== null`; default handler sends `POST /api/auth/logout` with `credentials: 'same-origin'`, configurable via `logoutUrl` or `onLogout`).

## 2. Client-Side Session Hydration (`useSuiteSession`)

Services with `/api/auth/session` can wrap `SuiteShell` in a small client component using `useSuiteSession`:

```tsx
'use client';

import type { ReactNode } from 'react';
import { SuiteShell, useSuiteSession, type NavItem } from '@agent-fabric/core/ui';

export function ServiceChrome({
  nav,
  activeId,
  children,
}: {
  nav: readonly NavItem[];
  activeId?: string;
  children: ReactNode;
}) {
  const { user } = useSuiteSession('/api/auth/session');

  return (
    <SuiteShell
      service={{ slug: 'af-rsch', name: 'af-rsch', version: '1.0.0' }}
      nav={nav}
      activeId={activeId}
      user={user}
      settingsHref="/settings"
    >
      {children}
    </SuiteShell>
  );
}
```

`useSuiteSession(endpoint = '/api/auth/session')` returns `{ user, loading, error, refresh }`.

## 3. Content-Area Primitives

Replace ad-hoc wrappers and raw Tailwind colors/sizes with the token-backed primitives from `@agent-fabric/core/ui`:

- `PageLayout`: `max-w-7xl` padded container with an optional fixed-width `w-96` right-hand `assistantPanel`.
- `PageHeader`: page `title`, `description?`, and right-aligned `actions?`.
- `Section`: titled content block (`title?`, `description?`, `actions?`, `children`).
- `Card`: surface container (`title?`, `description?`, `footer?`, `children`).
- `DataTable`: typed sortable table (`columns`, `rows`, `sort`/`defaultSort`/`onSortChange`, `emptyMessage?`, `loading?`).
- `Toolbar`: filter/action bar (`children`, `actions?`).
- `EmptyState`: centered empty state (`icon?`, `title`, `description?`, `action?`).
- `FormField`: accessible field wrapper (`label`, `htmlFor?`, `hint?`, `error?`, `required?`, `children`).

```tsx
import { Card, DataTable, PageHeader, PageLayout, Section } from '@agent-fabric/core/ui';

export function ExamplePage() {
  return (
    <PageLayout assistantPanel={<div>Assistant</div>}>
      <PageHeader title="Documents" description="Indexed workspace items" />
      <Section title="Recent">
        <Card>
          <DataTable
            columns={[
              { key: 'title', header: 'Title', sortable: true },
              { key: 'status', header: 'Status', sortable: true },
            ]}
            rows={[{ title: 'Overview', status: 'ready' }]}
          />
        </Card>
      </Section>
    </PageLayout>
  );
}
```

## 4. Verifying with `af-verify --checks ui`

Enable the Suite Chrome check via `--checks ui` or `--only ui`:

```bash
af-verify --checks ui .
af-verify --only ui .
af-verify --only ui --strict-ui-tokens .
```

The `ui` check:

- **Fails** if `src/app/layout.tsx` (or `app/layout.tsx`) does not render `<SuiteShell`.
- **Fails** if `src/app` or `src/components` imports `Sidebar` directly, passes `AppShell` free slots (`sidebarHeader`, `sidebarFooter`, `topbar`, `header`), or defines a custom `AppChrome` / `Sidebar` component.
- **Reports** raw Tailwind color classes (`bg-white`, `bg-gray-*`, `text-slate-*`, `bg-[#...]`) and arbitrary-size classes (`w-[...]`, `p-[...]`, `text-[...]`) as warnings by default, or **fails** when `--strict-ui-tokens` (or `uiCheck(dir, { strictUiTokens: true })`) is enabled.

### Visual Gallery Helper

`packages/verify/src/gallery.ts` provides `buildGalleryHtml(entries)` for side-by-side `1440` and `390` viewport reports across `light` and `dark` themes, plus `captureSuiteGallery(options)` which lazily imports `playwright` when installed.
