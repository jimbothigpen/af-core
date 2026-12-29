// af-verify-adapter: OIDC callback route over @agent-fabric/core/auth createOidcRoutes.
import type { OidcHandlers } from '@agent-fabric/core/auth';
import { templateOidcRoutes } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export const GET: OidcHandlers['callback'] = (request) => templateOidcRoutes.callback(request);
