/**
 * Allowed verbs in `<service>:<thing>:<verb>` rights (rule 6).
 * Only `<service>:admin` has two parts.
 */
export const rightVerbs = Object.freeze(['read', 'write', 'delete', 'run', 'approve'] as const);
export type RightVerb = (typeof rightVerbs)[number];

export const rightsContract = Object.freeze({
  verbs: rightVerbs,
  adminVerb: 'admin' as const,
});
