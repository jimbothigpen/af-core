/**
 * Core's tables for the external MCP servers a service calls
 * (`mcp_client_servers`, `mcp_client_server_choices`). A table a service made
 * itself under the first name is brought to this form; the choices it kept in
 * `users.preferences.mcpDefaultServerIds` move into the second table.
 */
import type { Migration } from './migrate.js';
import { MigrationValueError, type MigrationMisfit } from './normalize.js';
import type { PgTransactionClient, SqliteTransactionClient } from './transaction.js';

const TABLE = 'mcp_client_servers';
const CHOICES = 'mcp_client_server_choices';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SCOPES = ['global_required', 'global_optional', 'user'];

function createStatements(pg: boolean): string[] {
  const id = pg ? 'uuid' : 'text';
  const json = pg ? 'jsonb' : 'text';
  const time = pg ? 'timestamptz NOT NULL DEFAULT now()' : 'integer NOT NULL';
  const flag = (column: string, on: boolean): string =>
    pg
      ? `${column} boolean NOT NULL DEFAULT ${on}`
      : `${column} integer NOT NULL DEFAULT ${on ? 1 : 0} CHECK (${column} IN (0, 1))`;
  const emptyList = pg ? `'[]'::jsonb` : `'[]'`;
  return [
    `CREATE TABLE IF NOT EXISTS ${TABLE} (
      id ${id} PRIMARY KEY${pg ? ' DEFAULT gen_random_uuid()' : ''},
      tenant_id text NOT NULL DEFAULT 'default',
      name text NOT NULL,
      url text NOT NULL,
      scope text NOT NULL DEFAULT 'user' CHECK (scope IN ('global_required', 'global_optional', 'user')),
      owner_subject text,
      ${flag('is_enabled', true)},
      ${flag('is_default_enabled', true)},
      auth_header_name text NOT NULL DEFAULT '',
      encrypted_auth_header_value text,
      allowed_tools ${json} NOT NULL DEFAULT ${emptyList},
      allowed_groups ${json} NOT NULL DEFAULT ${emptyList},
      timeout_ms integer NOT NULL DEFAULT 30000,
      created_at ${time},
      updated_at ${time}
    )`,
    `CREATE INDEX IF NOT EXISTS ${TABLE}_tenant_id_scope_idx ON ${TABLE} (tenant_id, scope)`,
    `CREATE TABLE IF NOT EXISTS ${CHOICES} (
      tenant_id text NOT NULL DEFAULT 'default',
      subject text NOT NULL,
      mcp_client_server_id ${id} NOT NULL REFERENCES ${TABLE} (id) ON DELETE CASCADE,
      ${flag('is_enabled', true)},
      created_at ${time},
      updated_at ${time},
      PRIMARY KEY (tenant_id, subject, mcp_client_server_id)
    )`,
  ];
}

type Row = Record<string, unknown>;
interface Query {
  sql: string;
  values?: unknown[];
}
/** Statements in order, each answered with its rows: one script for both backends. */
type Script<T> = Generator<Query, T, Row[]>;

function* columnsOf(pg: boolean, table: string): Script<Set<string>> {
  const found = yield pg
    ? {
        sql: `SELECT attname AS name FROM pg_attribute
              WHERE attrelid = to_regclass(quote_ident(current_schema()) || '.' || quote_ident($1))
                AND attnum > 0 AND NOT attisdropped`,
        values: [table],
      }
    : { sql: `SELECT name FROM pragma_table_info('${table}')` };
  return new Set(found.map((row) => String(row.name)));
}

const isLegacy = (columns: ReadonlySet<string>): boolean => columns.size > 0 && !columns.has('is_enabled');

/** A legacy column under its snake_case or camelCase name. */
function pick(row: Row, ...names: string[]): unknown {
  for (const name of names) if (row[name] !== undefined) return row[name];
  return undefined;
}

function stringList(value: unknown): string[] | null {
  let parsed: unknown = value ?? [];
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return null;
    }
  }
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : null;
}

function time(value: unknown): Date | null {
  if (value === undefined || value === null) return new Date();
  const date = value instanceof Date ? value : new Date(typeof value === 'number' ? value : String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

interface LegacyServer {
  id: string;
  tenantId: unknown;
  values: unknown[];
}

/** Reads a table of the old form; every value that does not fit is counted. */
function* readLegacy(pg: boolean): Script<{ servers: LegacyServer[]; misfits: MigrationMisfit[] }> {
  if (!isLegacy(yield* columnsOf(pg, TABLE))) return { servers: [], misfits: [] };
  const counts = new Map<string, { count: number; expected: string }>();
  const misfit = (column: string, expected: string): void => {
    counts.set(column, { count: (counts.get(column)?.count ?? 0) + 1, expected });
  };
  const flag = (value: unknown, fallback: boolean): unknown => {
    const on = value === undefined || value === null ? fallback : Boolean(value);
    return pg ? on : Number(on);
  };
  const at = (value: Date | null): unknown => (pg ? value : value?.getTime());
  const found = yield { sql: `SELECT * FROM ${TABLE}` };
  const servers = found.map((row) => {
    const id = String(row.id);
    // SQLite keeps ids as they are.
    if (pg && !UUID.test(id)) misfit('id', 'uuid');
    const scope = String(row.scope ?? 'global_optional');
    if (!SCOPES.includes(scope)) misfit('scope', SCOPES.join(' | '));
    const tools = stringList(pick(row, 'allowed_tools', 'allowedTools'));
    if (!tools) misfit('allowed_tools', 'a JSON list');
    const groups = stringList(pick(row, 'allowed_groups', 'allowedGroups'));
    if (!groups) misfit('allowed_groups', 'a JSON list');
    const created = time(pick(row, 'created_at', 'createdAt'));
    if (!created) misfit('created_at', 'timestamptz');
    const updated = time(pick(row, 'updated_at', 'updatedAt'));
    if (!updated) misfit('updated_at', 'timestamptz');
    const tenantId = row.tenant_id ?? 'default';
    return {
      id,
      tenantId,
      values: [
        id,
        tenantId,
        row.name,
        row.url,
        scope,
        pick(row, 'owner_user_id', 'ownerUserId') || null,
        flag(row.enabled, true),
        flag(pick(row, 'default_enabled', 'defaultEnabled'), false),
        pick(row, 'auth_header_name', 'authHeaderName') ?? '',
        pick(row, 'auth_header_enc', 'authHeaderEnc') || null,
        JSON.stringify(tools ?? []),
        JSON.stringify(groups ?? []),
        pick(row, 'timeout_ms', 'timeoutMs') ?? 30000,
        at(created),
        at(updated),
      ],
    };
  });
  return { servers, misfits: [...counts].map(([column, value]) => ({ table: TABLE, column, ...value })) };
}

function* moveChoices(pg: boolean, servers: readonly LegacyServer[]): Script<void> {
  if (!(yield* columnsOf(pg, 'users')).has('preferences')) return;
  const tenants = new Map(servers.map((server) => [server.id, server.tenantId]));
  for (const user of yield { sql: 'SELECT id, preferences FROM users' }) {
    let preferences: unknown = user.preferences;
    try {
      if (typeof preferences === 'string') preferences = JSON.parse(preferences);
    } catch {
      continue;
    }
    const chosen = (preferences as { mcpDefaultServerIds?: unknown } | null)?.mcpDefaultServerIds;
    if (!chosen || typeof chosen !== 'object' || Array.isArray(chosen)) continue;
    const now = pg ? new Date() : Date.now();
    for (const [serverId, enabled] of Object.entries(chosen)) {
      if (!tenants.has(serverId)) continue;
      yield {
        sql: `INSERT INTO ${CHOICES} (tenant_id, subject, mcp_client_server_id, is_enabled, created_at, updated_at)
              VALUES ($1, $2, $3, $4, $5, $6)`,
        values: [tenants.get(serverId), String(user.id), serverId, pg ? Boolean(enabled) : Number(Boolean(enabled)), now, now],
      };
    }
  }
}

function* migrate(pg: boolean): Script<void> {
  if (pg && (yield* columnsOf(pg, TABLE)).size > 0) yield { sql: `LOCK TABLE ${TABLE} IN ACCESS EXCLUSIVE MODE` };
  const { servers, misfits } = yield* readLegacy(pg);
  if (misfits.length > 0) throw new MigrationValueError(misfits);
  const legacy = isLegacy(yield* columnsOf(pg, TABLE));
  // The rows are held in `servers`; the transaction of the runner covers both steps.
  if (legacy) yield { sql: `DROP TABLE ${TABLE}` };
  for (const sql of createStatements(pg)) yield { sql };
  if (!legacy) return;
  for (const server of servers) {
    yield {
      sql: `INSERT INTO ${TABLE} (id, tenant_id, name, url, scope, owner_subject, is_enabled, is_default_enabled,
              auth_header_name, encrypted_auth_header_value, allowed_tools, allowed_groups, timeout_ms, created_at, updated_at)
            VALUES (${server.values.map((_, index) => `$${index + 1}`).join(', ')})`,
      values: server.values,
    };
  }
  yield* moveChoices(pg, servers);
}

function runSqlite<T>(tx: SqliteTransactionClient, script: Script<T>): T {
  let step = script.next();
  while (!step.done) {
    const { sql, values = [] } = step.value;
    const statement = tx.sqlite.prepare(sql.replace(/\$\d+/g, '?'));
    let found: Row[] = [];
    if (statement.reader) found = statement.all(...values) as Row[];
    else statement.run(...values);
    step = script.next(found);
  }
  return step.value;
}

async function runPg<T>(tx: PgTransactionClient, script: Script<T>): Promise<T> {
  let step = script.next();
  while (!step.done) {
    const found = await tx.client.query(step.value.sql, step.value.values ?? []);
    step = script.next(found.rows as Row[]);
  }
  return step.value;
}

/**
 * The migrations of the external MCP servers. A service adds them when it
 * mounts `createMcpServerRoutes`; run them after `coreMigrations`.
 */
export const mcpServersMigrations: Migration[] = [
  {
    id: '0012_mcp_client_servers',
    pg: [],
    sqlite: [],
    check(tx) {
      if (tx.backend === 'sqlite') return runSqlite(tx, readLegacy(false)).misfits;
      return runPg(tx, readLegacy(true)).then((read) => read.misfits);
    },
    run(tx) {
      return tx.backend === 'sqlite' ? runSqlite(tx, migrate(false)) : runPg(tx, migrate(true));
    },
  },
];
