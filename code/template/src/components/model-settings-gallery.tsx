'use client';

import { useState } from 'react';
import { ModelRolesPanel, ProvidersPanel, type ProviderListItem, type ModelRolesLoadResult } from '@agent-fabric/core/ui';
import type { ModelRoleDefinition } from '@agent-fabric/core/ui';

export function ModelSettingsGallery({ definitions }: { definitions: readonly ModelRoleDefinition[] }) {
const [providers, setProviders] = useState<ProviderListItem[]>([{
id: 'example', type: 'openai', name: 'Example provider', config: { apiKey: '********' },
chatModels: [{ key: 'example-chat', name: 'Example chat' }],
embeddingModels: [{ key: 'example-embedding', name: 'Example embedding' }],
}]);
const [roles, setRoles] = useState<ModelRolesLoadResult>({ definitions, roles: {} });
const api = {
list: async () => providers,
create: async (input: { type: string; name: string; config: Record<string, unknown> }) => { setProviders(previous => [...previous, { ...input, id: crypto.randomUUID(), config: { ...input.config, apiKey: '********' } }]); },
update: async () => { throw new Error('Gallery: provider editing is disabled'); },
remove: async (id: string) => { setProviders(previous => previous.filter(provider => provider.id !== id)); },
addModel: async () => { throw new Error('Gallery: model editing is disabled'); },
removeModel: async () => { throw new Error('Gallery: model editing is disabled'); },
};
return <div className="space-y-6">
<ProvidersPanel api={api} />
<ModelRolesPanel providersApi={api} api={{
load: async () => roles,
save: async (saved) => { setRoles(previous => ({ ...previous, roles: saved })); },
test: async () => ({ ok: false, message: 'Gallery only: no model is contacted.' }),
}} />
</div>;
}
