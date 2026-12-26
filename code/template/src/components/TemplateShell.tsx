'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { SuiteShell, type NavItem, type SuiteServiceMeta, type SuiteUser } from '@agent-fabric/core/ui';

export function TemplateShell({
  service,
  nav,
  user,
  children,
}: {
  service: SuiteServiceMeta;
  nav: readonly NavItem[];
  user: SuiteUser | null;
  children: ReactNode;
}) {
  const pathname = usePathname();
  return (
    <SuiteShell
      service={service}
      nav={nav}
      currentPath={pathname ?? '/'}
      settingsHref="/settings"
      user={user}
    >
      {children}
    </SuiteShell>
  );
}
