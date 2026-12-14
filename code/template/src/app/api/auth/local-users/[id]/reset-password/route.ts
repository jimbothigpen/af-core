import { handleLocalUsersRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return handleLocalUsersRequest(request);
}

export async function GET(request: Request): Promise<Response> {
  return handleLocalUsersRequest(request);
}

export async function PATCH(request: Request): Promise<Response> {
  return handleLocalUsersRequest(request);
}

export async function PUT(request: Request): Promise<Response> {
  return handleLocalUsersRequest(request);
}

export async function DELETE(request: Request): Promise<Response> {
  return handleLocalUsersRequest(request);
}
