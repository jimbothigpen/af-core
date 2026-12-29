import { createCatchAllRoute } from '@agent-fabric/core/auth';
import { handleLocalUsersRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export const { GET, POST, PUT, PATCH, DELETE } = createCatchAllRoute((request) => handleLocalUsersRequest(request));
