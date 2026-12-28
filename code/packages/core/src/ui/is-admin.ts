/**
 * Whether a `/api/auth/session` reply (or the user object in it) names an admin.
 * For what the browser shows only; the server checks every request itself.
 */
export function isAdminSession(session: unknown): boolean {
  if (!session || typeof session !== 'object') return false;
  const record = session as { authenticated?: unknown; user?: unknown };
  if (record.authenticated === false) return false;
  const user = ('user' in record ? record.user : record) as { role?: unknown; roles?: unknown } | null | undefined;
  if (!user || typeof user !== 'object') return false;
  return user.role === 'admin' || (Array.isArray(user.roles) && user.roles.includes('admin'));
}
