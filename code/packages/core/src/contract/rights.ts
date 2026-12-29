/**
 * Allowed verbs in `<service>:<thing>:<verb>` rights (rule 6).
 * Only `<service>:admin` has two parts.
 */
export const rightVerbs = Object.freeze(['read', 'write', 'delete', 'run', 'approve'] as const);
export type RightVerb = (typeof rightVerbs)[number];

export const rightsContract = Object.freeze({
  verbs: rightVerbs,
  adminVerb: 'admin' as const,
  /** What may follow `<service>:` in a held right to cover every right of that service. `*` alone covers all. */
  serviceWildcards: Object.freeze(['*', 'admin'] as const),
});

/**
 * Whether the held right covers the asked one for `service` (rule 6). Wildcards
 * are read in `held` only. The plain word `admin` covers nothing.
 */
export function serviceRightCovers(service: string, held: string, asked: string): boolean {
  if (held === 'admin') return false;
  if (held === '*' || held === asked) return true;
  return (
    asked.startsWith(`${service}:`) &&
    rightsContract.serviceWildcards.some((wildcard) => held === `${service}:${wildcard}`)
  );
}

/**
 * Whether the actor may read and change the settings: the role `admin`, `*`, or,
 * when `service` is given, a right that covers `<service>:config:write`.
 */
export function mayConfigureService(
  actor: { roles?: readonly string[]; scopes?: readonly string[]; grants?: readonly string[] },
  service?: string,
): boolean {
  if (actor.roles?.includes('admin') === true) return true;
  return [...(actor.scopes ?? []), ...(actor.grants ?? [])].some(
    (held) => held === '*' || (service !== undefined && serviceRightCovers(service, held, `${service}:config:write`)),
  );
}
