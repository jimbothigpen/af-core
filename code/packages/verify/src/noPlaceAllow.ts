/**
 * Catalogue ids a service may answer with `alignment.noPlace`. Core-owned and
 * reviewed: an id belongs here only when a service cannot do the work and no
 * approved exception covers it. Empty on purpose. Every `af-` service has a
 * place for every entry (chat, model lists, agents, A2A, reranker, speech, OCR),
 * and the operator test is whether a service that conforms keeps no exemption.
 * The way to leave an entry out is an approved `alignment.exceptions` entry in
 * `af-verify.json` (`reason`, `coreLacks`, `approvedBy`, `files`).
 */
export const NO_PLACE_ALLOW: readonly string[] = [];
