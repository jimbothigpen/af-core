import { createNotFoundRoute } from '@agent-fabric/core/contract';

export const dynamic = 'force-dynamic';

const notFound = createNotFoundRoute();

export const GET = notFound;
export const POST = notFound;
export const PUT = notFound;
export const PATCH = notFound;
export const DELETE = notFound;
export const HEAD = notFound;
export const OPTIONS = notFound;
