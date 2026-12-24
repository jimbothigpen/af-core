/**
 * `@agent-fabric/models/http` — the model settings API as Web-Standard route
 * handlers. A service wraps them in its own route files.
 */

export * from './contract.js';
export { createModelSettingsHandlers } from './handlers.js';
export type {
  AuditEvent,
  ExtraContext,
  ModelSettingsHandlers,
  ModelSettingsOptions,
  RouteContext,
  RouteHandler,
} from './handlers.js';
export { createSecretsPort } from './secrets.js';
export { modelRegistryPort } from './registryPort.js';
export { DEFAULT_TEST_TIMEOUT_MS } from './probe.js';
