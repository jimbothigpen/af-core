import {
  apiKeysMigrations, auditMigrations, coreMigrations, usersMigrations, type Migration,
} from '../../src/db/index.js';

const RELEASED_CORE = [
  '0001_core_tables', '0002_local_users', '0003_local_user_revocation', '0004_tenant_app_config',
  '0005_user_sessions_text_user_id', '0006_idempotency', '0007_events', '0008_event_webhooks',
  '0009_event_cursors', '0010_event_webhook_deliveries',
];
const RELEASED_OPT_IN = [
  '0004_users_shared_columns', '0005_api_keys_shared_columns', '0006_audit_logs_shared_columns',
  '0007_audit_logs_tenant_created_id_idx',
];

/** `coreMigrations` as 0.4.4 had it. */
export const core044: Migration[] = coreMigrations.filter((m) => RELEASED_CORE.includes(m.id));

/** The migrations a 0.4.4 service with every core table ran. */
export const release044: Migration[] = [
  ...core044,
  ...[...usersMigrations, ...apiKeysMigrations, ...auditMigrations].filter((m) => RELEASED_OPT_IN.includes(m.id)),
];

export const U1 = '11111111-1111-4111-8111-111111111111';
export const L1 = '22222222-2222-4222-8222-222222222222';
export const K1 = '33333333-3333-4333-8333-333333333333';
export const K2 = '44444444-4444-4444-8444-444444444444';

/** Rows as 0.4.4 wrote them; `ts` renders an epoch-ms value for the backend. */
export function rows044(ts: (ms: number) => string, yes: string): string[] {
  const t = ts(1_700_000_000_000);
  return [
    `INSERT INTO users (id, email, groups, preferences, is_active, created_at, updated_at) VALUES ('${U1}', 'a@example.test', '["ops"]', '{"theme":"dark"}', ${yes}, ${t}, ${t})`,
    `INSERT INTO local_users (id, username, password_hash, created_at, updated_at) VALUES ('${L1}', 'loc', 'h', ${t}, ${t})`,
    `INSERT INTO user_sessions (id, user_id, data, expires_at, created_at) VALUES ('s-user', '${U1}', '{"data":{"a":1},"lastAccessedAt":1}', ${ts(4_000_000_000_000)}, ${t})`,
    `INSERT INTO user_sessions (id, user_id, data, expires_at, created_at) VALUES ('s-local', '${L1}', NULL, ${ts(4_000_000_000_000)}, ${t})`,
    `INSERT INTO user_sessions (id, user_id, data, expires_at, created_at) VALUES ('s-oidc', 'idp|abc', NULL, ${ts(4_000_000_000_000)}, ${t})`,
    `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, scopes, created_at) VALUES ('${K1}', '${U1}', 'mine', 'h1', 'p1', '["read"]', ${t})`,
    `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, created_by, created_at) VALUES ('${K2}', NULL, 'machine', 'h2', 'p2', '${L1}', ${t})`,
    `INSERT INTO audit_logs (id, action, detail, detail_json, created_at) VALUES ('55555555-5555-4555-8555-555555555555', 'x', '{"n":1}', '{"n":1}', ${t})`,
    `INSERT INTO app_config (key, value, updated_at) VALUES ('k', 'v', ${t})`,
    `INSERT INTO af_events (event_id, tenant_id, name, data, created_at) VALUES ('66666666-6666-4666-8666-666666666666', 'default', 'e', '{}', ${t})`,
    `INSERT INTO af_event_webhook_deliveries (subscription_id, event_id, claimed_by, claimed_until, delivered_at, created_at) VALUES ('sub', 'ev', 'me', 0, 1700000000000, 1700000000000)`,
  ];
}
