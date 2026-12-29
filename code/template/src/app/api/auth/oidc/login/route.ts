// af-verify-adapter: OIDC login route over @agent-fabric/core/auth createOidcRoutes.
import type { OidcHandlers } from '@agent-fabric/core/auth';
import { templateOidcRoutes } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export const GET: OidcHandlers['login'] = (request) => templateOidcRoutes.login(request);
