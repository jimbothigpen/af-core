'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import {
  SuiteShell,
  type NavItem,
  type SuiteHealthData,
  type SuiteServiceMeta,
  type SuiteUser,
} from '@agent-fabric/core/ui';

export function TemplateShell({
  service,
  nav,
  user,
  health,
  children,
}: {
  service: SuiteServiceMeta;
  nav: readonly NavItem[];
  user: SuiteUser | null;
  health?: SuiteHealthData | null;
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
      health={user ? health : null}
    >
      {children}
    </SuiteShell>
  );
}
