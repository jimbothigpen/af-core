/**
 * The model roles every af service has. A service declares them with
 * {@link defineModelRoles} and adds its own roles to the list.
 */

import {
  defineRoleCatalogue,
  type DefineRoleCatalogueOptions,
  type RoleCatalogue,
  type RoleCatalogueEntry,
} from './roleSettings.js';

export type ModelRoleCategory = 'chat' | 'retrieval' | 'decision' | 'speech' | 'document';

export type StandardModelRoleKey =
  | 'agent'
  | 'utility'
  | 'embedding'
  | 'reranker'
  | 'decision'
  | 'stt'
  | 'tts'
  | 'ocr'
  | 'pii_guard';

/** Group titles for the model roles panel, in the order they are shown. */
export const MODEL_ROLE_CATEGORY_LABELS: Readonly<Record<ModelRoleCategory, string>> = Object.freeze({
  chat: 'Chat',
  retrieval: 'Retrieval',
  decision: 'Decision',
  speech: 'Speech',
  document: 'Documents',
});

function role(
  key: StandardModelRoleKey,
  category: ModelRoleCategory,
  name: string,
  description: string,
  defaultFailOpen = false,
): Readonly<RoleCatalogueEntry<StandardModelRoleKey>> {
  return Object.freeze({ key, name, category, description, defaultFailOpen });
}

export const STANDARD_MODEL_ROLES: readonly Readonly<RoleCatalogueEntry<StandardModelRoleKey>>[] = Object.freeze([
  role('agent', 'chat', 'Agent', 'The model of the agents inside the service.'),
  role('utility', 'chat', 'Utility', 'Short side tasks.'),
  role('embedding', 'retrieval', 'Embedding', 'Turns text into vectors for search.'),
  role('reranker', 'retrieval', 'Reranker', 'Orders search results by relevance. Takes a rerank model.', true),
  role('decision', 'decision', 'Decision', 'Small, quick yes/no and choice questions.', true),
  role('stt', 'speech', 'Speech to text', 'Transcribes audio.'),
  role('tts', 'speech', 'Text to speech', 'Reads text aloud.'),
  role('ocr', 'document', 'OCR', 'Reads text from images and scanned documents.'),
  // Optional: with no model, text passes through. A configured guard that fails blocks the text.
  role('pii_guard', 'document', 'PII guard', 'Checks text for personal data before it goes out.'),
]);

export interface DefineModelRolesOptions<Own extends string = never>
  extends Pick<DefineRoleCatalogueOptions<StandardModelRoleKey | Own>, 'settings' | 'env'> {
  /** The service's own roles, listed after the standard ones. */
  own?: readonly RoleCatalogueEntry<Own>[];
}

/**
 * {@link defineRoleCatalogue} with the standard roles and the service's own.
 * Throws if two roles share a key. A role without a model is allowed.
 */
export function defineModelRoles<Own extends string = never>(
  service: string,
  options: DefineModelRolesOptions<Own> = {},
): RoleCatalogue<StandardModelRoleKey | Own> {
  const { own = [], ...catalogueOptions } = options;
  return defineRoleCatalogue<StandardModelRoleKey | Own>(service, [...STANDARD_MODEL_ROLES, ...own], catalogueOptions);
}
