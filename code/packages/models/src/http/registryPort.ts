import type { ModelRegistry } from '../registry.js';
import type { ModelSettingsRegistry, ProviderRecord } from './contract.js';

/**
 * Adapts the shared `ModelRegistry`, whose `getActiveProviders()` carries no
 * `type` or `config`, to the settings port.
 */
export function modelRegistryPort(registry: ModelRegistry): ModelSettingsRegistry {
  return {
    async getActiveProviders(): Promise<ProviderRecord[]> {
      const listed = new Map((await registry.getActiveProviders()).map((p) => [p.id, p]));
      return registry.activeProviders.map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        config: p.config,
        chatModels: listed.get(p.id)?.chatModels ?? p.chatModels ?? [],
        embeddingModels: listed.get(p.id)?.embeddingModels ?? p.embeddingModels ?? [],
      }));
    },
    addProvider: (type, name, config) => registry.addProvider(type, name, config),
    updateProvider: (id, name, config) => registry.updateProvider(id, name, config),
    removeProvider: (id) => registry.removeProvider(id),
    // The registry reads models through loadProviders(), so reload after a change.
    async addProviderModel(id, type, model) {
      await registry.addProviderModel(id, type, model);
      await registry.reload();
    },
    async removeProviderModel(id, type, modelKey) {
      await registry.removeProviderModel(id, type, modelKey);
      await registry.reload();
    },
  };
}
