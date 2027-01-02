/**
 * `@agent-fabric/core/next` as a server component sees it (the `react-server`
 * export condition): `ServiceShell` with the version core resolves, the one
 * `/api/health` reports. The version reaches the browser only with a rendered
 * shell, so a signed-out page does not carry it.
 */

import type { ReactNode } from 'react';
import { resolveVersion } from '../ops/version.js';
import { ServiceShell as ClientServiceShell, type ServiceShellProps } from './index.js';

export type {
  ServiceShellLiveNav,
  ServiceShellNavBadge,
  ServiceShellNavBadgeTone,
  ServiceShellNavItem,
  ServiceShellProps,
  ServiceShellService,
  ServiceShellSession,
  ServiceShellUserFields,
} from './index.js';

export function ServiceShell({ service, ...props }: ServiceShellProps): ReactNode {
  return <ClientServiceShell {...props} service={{ ...service, version: resolveVersion().version }} />;
}
