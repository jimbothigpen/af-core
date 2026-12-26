/**
 * Human-readable user label helper for `@agent-fabric/core/ui`.
 *
 * Resolves a session or user object in priority order:
 * display name, user name, e-mail, short id.
 */

export interface UserLabelFields {
  displayName?: unknown;
  display_name?: unknown;
  name?: unknown;
  label?: unknown;
  username?: unknown;
  userName?: unknown;
  user_name?: unknown;
  preferred_username?: unknown;
  email?: unknown;
  mail?: unknown;
  id?: unknown;
  userId?: unknown;
  user_id?: unknown;
  sub?: unknown;
}

export interface UserLabelInput extends UserLabelFields {
  authenticated?: unknown;
  user?: UserLabelFields | null;
}

const SHORT_ID_LENGTH = 8;

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function shortenId(id: string): string {
  return id.length > SHORT_ID_LENGTH ? `${id.slice(0, SHORT_ID_LENGTH)}…` : id;
}

/**
 * Returns the best human-readable label for a session or user object:
 * display name, user name, e-mail, or shortened id (in that order).
 * Returns `null` when unauthenticated or no identifying field is present.
 */
export function userLabel(session: UserLabelInput | null | undefined): string | null {
  if (!session || typeof session !== 'object') return null;
  if (session.authenticated === false) return null;

  const candidate = 'user' in session ? session.user : session;
  if (!candidate || typeof candidate !== 'object') return null;

  const displayName =
    asNonEmptyString(candidate.displayName) ??
    asNonEmptyString(candidate.display_name) ??
    asNonEmptyString(candidate.name) ??
    asNonEmptyString(candidate.label);
  if (displayName) return displayName;

  const userName =
    asNonEmptyString(candidate.username) ??
    asNonEmptyString(candidate.userName) ??
    asNonEmptyString(candidate.user_name) ??
    asNonEmptyString(candidate.preferred_username);
  if (userName) return userName;

  const email = asNonEmptyString(candidate.email) ?? asNonEmptyString(candidate.mail);
  if (email) return email;

  const rawId =
    asNonEmptyString(candidate.id) ??
    asNonEmptyString(candidate.userId) ??
    asNonEmptyString(candidate.user_id) ??
    asNonEmptyString(candidate.sub);
  if (rawId) return shortenId(rawId);

  return null;
}
