/** What checkAlignment knows about a service, for the conditions below. */
export interface NoPlaceFacts {
  /** The name its package.json, go.mod or pyproject.toml declares. */
  declaredName: string | undefined;
  /** Where it serves an OAuth authorization server endpoint, if it does. */
  authorizationServer: { file: string; line: number } | undefined;
}

/** Why the service may not answer the id with `alignment.noPlace`, else `undefined`. */
export type NoPlaceCondition = (facts: NoPlaceFacts) => string | undefined;

export const NO_PLACE_CONDITIONS: Readonly<Record<string, NoPlaceCondition>> = {
  'af-keys-introspection': ({ declaredName }) =>
    declaredName === 'af-keys' ? undefined : 'is only for the service af-keys, the authority itself',
  'ui-oauth-consent': ({ authorizationServer }) =>
    authorizationServer &&
    `is only for a service that is not an OAuth authorization server (${authorizationServer.file}:${authorizationServer.line} serves one of its endpoints)`,
};

/**
 * Catalogue ids a service may answer with `alignment.noPlace`, each only under
 * its condition above. Core-owned and reviewed: an id belongs here only when a
 * service cannot do the work and no approved exception covers it. The way to
 * leave any other entry out is an approved `alignment.exceptions` entry in
 * `af-verify.json` (`reason`, `coreLacks`, `approvedBy`, `files`).
 */
export const NO_PLACE_ALLOW: readonly string[] = Object.keys(NO_PLACE_CONDITIONS);
