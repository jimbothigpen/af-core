/**
 * The external MCP servers a service calls (`@agent-fabric/core/mcp`): their
 * store in core's tables, who may see and change each one, and the servers a
 * session may use. The auth value is stored encrypted and leaves this module
 * only inside the requests to its own server.
 */

import { randomUUID } from 'node:crypto';
import { normalizeTenantId, type Actor } from '../auth/actor.js';
import { decryptSecret, encryptSecret } from '../config/crypto.js';
import type { DbClient } from '../db/client.js';
import { PublicError } from '../ops/errors.js';
import { assertPublicUrl, resolveTargets, SafeFetchError } from '../net/safeFetch.js';
import { createMcpClient, type McpClient } from './client.js';

export type McpServerScopeName = 'global_required' | 'global_optional' | 'user';

/** The caller of the routes, and the user of a session. */
export interface McpServerUser extends Actor {
  /** Group names, matched against a shared server's `allowedGroups`. */
  groups?: readonly string[];
}

export interface McpServerRecord {
  id: string;
  tenantId: string;
  name: string;
  url: string;
  scope: McpServerScopeName;
  /** Subject that owns a `user` server; `null` for shared ones. */
  ownerSubject: string | null;
  enabled: boolean;
  defaultEnabled: boolean;
  authHeaderName: string;
  encryptedAuthHeaderValue: string | null;
  allowedTools: string[];
  allowedGroups: string[];
  timeoutMs: number;
}

export type NewMcpServer = Omit<McpServerRecord, 'id'>;

/** One server as a session may use it. */
export interface ResolvedMcpServer {
  id: string;
  name: string;
  url: string;
  scope: McpServerScopeName;
  /** Every session uses it. */
  required: boolean;
  /** On unless the session says otherwise: the user's own choice, else the server's default. */
  effectiveDefault: boolean;
  /** Empty means every tool. */
  allowedTools: string[];
  timeoutMs: number;
  /** Core's MCP client with the auth header, the address checks and the tool list applied. */
  client: McpClient;
}

export interface McpServerRegistryOptions {
  /** Gives `APP_ENCRYPTION_KEY` and the `OUTBOUND_*` variables; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Overrides the saved outbound setting and `OUTBOUND_ALLOW_PRIVATE`. */
  egress?: 'public' | 'private';
  /** Told when a stored server cannot be used (for example an unreadable auth value). */
  onError?: (error: unknown, context: { serverId: string }) => void;
}

export interface McpServerRegistry {
  /**
   * Lists every tenant id that has saved MCP servers, sorted.
   * Crosses tenant boundaries: for server-side background work only, never for a request handler.
   */
  tenantIds(): Promise<string[]>;
  list(tenantId: string): Promise<McpServerRecord[]>;
  get(tenantId: string, id: string): Promise<McpServerRecord | null>;
  insert(server: NewMcpServer): Promise<McpServerRecord>;
  save(server: McpServerRecord): Promise<void>;
  remove(tenantId: string, id: string): Promise<boolean>;
  /** The subject's own choices by server id. */
  choices(tenantId: string, subject: string): Promise<Map<string, boolean>>;
  /** `null` removes the choice. */
  setChoice(tenantId: string, subject: string, id: string, enabled: boolean | null): Promise<void>;
  encrypt(value: string): string;
  /** Refuses an address the deployment may not call (`PublicError` `blocked_address`). */
  assertAddress(url: string): Promise<void>;
  /** A client for one server; the stored auth value is read here. */
  connect(server: Pick<McpServerRecord, 'url' | 'authHeaderName' | 'encryptedAuthHeaderValue' | 'allowedTools' | 'timeoutMs'>): McpClient;
  /** A client for an address that is not stored. */
  connectWith(target: { url: string; authHeaderName: string; authHeaderValue: string; timeoutMs: number }): McpClient;
  /** The enabled servers a session of `user` may use: own ones and the shared ones of the user's groups. */
  resolveMcpServers(user: McpServerUser): Promise<ResolvedMcpServer[]>;
}

export function isMcpServerAdmin(user: Actor): boolean {
  return user.roles?.includes('admin') === true || user.scopes?.includes('*') === true || user.grants?.includes('*') === true;
}

const isOwner = (server: McpServerRecord, user: Actor): boolean =>
  server.scope === 'user' && Boolean(user.subject) && server.ownerSubject === user.subject;

/** Whether a session of `user` may call the server, leaving `enabled` aside. */
function mayUse(server: McpServerRecord, user: McpServerUser): boolean {
  if (server.scope === 'user') return isOwner(server, user);
  if (isMcpServerAdmin(user) || server.allowedGroups.length === 0) return true;
  return server.allowedGroups.some((group) => user.groups?.includes(group));
}

/** What `user` may do with a server of the user's own tenant. */
export function mcpServerAccess(server: McpServerRecord, user: McpServerUser): { visible: boolean; canEdit: boolean; isOwner: boolean } {
  const own = isOwner(server, user);
  const canEdit = own || (server.scope !== 'user' && isMcpServerAdmin(user));
  return { visible: canEdit || (server.enabled && mayUse(server, user)), canEdit, isOwner: own };
}

export function effectiveMcpDefault(server: McpServerRecord, choice: boolean | undefined): boolean {
  return server.scope === 'global_required' || (choice ?? server.defaultEnabled);
}

type Row = Record<string, unknown>;

const COLUMNS = [
  'id',
  'tenant_id',
  'name',
  'url',
  'scope',
  'owner_subject',
  'is_enabled',
  'is_default_enabled',
  'auth_header_name',
  'encrypted_auth_header_value',
  'allowed_tools',
  'allowed_groups',
  'timeout_ms',
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const list = (value: unknown): string[] => {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  return Array.isArray(parsed) ? parsed.map(String) : [];
};

function toRecord(row: Row): McpServerRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    name: String(row.name),
    url: String(row.url),
    scope: row.scope as McpServerScopeName,
    ownerSubject: row.owner_subject === null ? null : String(row.owner_subject),
    enabled: Boolean(row.is_enabled),
    defaultEnabled: Boolean(row.is_default_enabled),
    authHeaderName: String(row.auth_header_name),
    encryptedAuthHeaderValue: row.encrypted_auth_header_value ? String(row.encrypted_auth_header_value) : null,
    allowedTools: list(row.allowed_tools),
    allowedGroups: list(row.allowed_groups),
    timeoutMs: Number(row.timeout_ms),
  };
}

/** The store and resolver over core's tables. Needs `mcpServersMigrations`. */
export function createMcpServerRegistry(db: DbClient, options: McpServerRegistryOptions = {}): McpServerRegistry {
  const env = options.env ?? process.env;
  // Unset, each call follows the saved outbound settings, then `env`.
  const egress = options.egress;
  const pg = db.backend === 'postgres';
  const bool = (value: boolean): unknown => (pg ? value : Number(value));
  const now = (): unknown => (pg ? new Date() : Date.now());

  async function query(sql: string, values: unknown[]): Promise<{ rows: Row[]; count: number }> {
    if (db.backend === 'postgres') {
      const result = await db.pool.query(sql, values);
      return { rows: result.rows as Row[], count: result.rowCount ?? 0 };
    }
    // SQLite numbers its parameters as `?1`, `?2`.
    const statement = db.sqlite.prepare(sql.replace(/\$(\d+)/g, '?$1'));
    const named = Object.fromEntries(values.map((value, index) => [index + 1, value]));
    const args = values.length > 0 ? [named] : [];
    if (statement.reader) {
      const rows = statement.all(...args) as Row[];
      return { rows, count: rows.length };
    }
    return { rows: [], count: statement.run(...args).changes };
  }

  const values = (server: McpServerRecord): unknown[] => [
    server.id,
    server.tenantId,
    server.name,
    server.url,
    server.scope,
    server.ownerSubject,
    bool(server.enabled),
    bool(server.defaultEnabled),
    server.authHeaderName,
    server.encryptedAuthHeaderValue,
    JSON.stringify(server.allowedTools),
    JSON.stringify(server.allowedGroups),
    server.timeoutMs,
  ];

  function connectWith(target: { url: string; authHeaderName: string; authHeaderValue: string; timeoutMs: number }): McpClient {
    return createMcpClient({
      url: target.url,
      timeoutMs: target.timeoutMs,
      egress,
      env,
      maxPages: 10,
      maxTools: 500,
      ...(target.authHeaderValue ? { headers: { [target.authHeaderName || 'Authorization']: target.authHeaderValue } } : {}),
    });
  }

  const registry: McpServerRegistry = {
    async tenantIds() {
      const found = await query('SELECT DISTINCT tenant_id FROM mcp_client_servers ORDER BY tenant_id', []);
      return found.rows.map((row) => String(row.tenant_id));
    },

    async list(tenantId) {
      const found = await query(
        `SELECT ${COLUMNS.join(', ')} FROM mcp_client_servers WHERE tenant_id = $1 ORDER BY created_at, id`,
        [normalizeTenantId(tenantId)],
      );
      return found.rows.map(toRecord);
    },

    async get(tenantId, id) {
      // PostgreSQL refuses to compare a `uuid` with other text.
      if (pg && !UUID.test(id)) return null;
      const found = await query(`SELECT ${COLUMNS.join(', ')} FROM mcp_client_servers WHERE tenant_id = $1 AND id = $2`, [
        normalizeTenantId(tenantId),
        id,
      ]);
      return found.rows[0] ? toRecord(found.rows[0]) : null;
    },

    async insert(server) {
      const record = { ...server, id: randomUUID(), tenantId: normalizeTenantId(server.tenantId) };
      const at = now();
      const all = [...values(record), at, at];
      await query(
        `INSERT INTO mcp_client_servers (${COLUMNS.join(', ')}, created_at, updated_at)
         VALUES (${all.map((_, index) => `$${index + 1}`).join(', ')})`,
        all,
      );
      return record;
    },

    async save(server) {
      const sets = COLUMNS.slice(2).map((column, index) => `${column} = $${index + 3}`);
      await query(
        `UPDATE mcp_client_servers SET ${sets.join(', ')}, updated_at = $${COLUMNS.length + 1}
         WHERE id = $1 AND tenant_id = $2`,
        [...values(server), now()],
      );
    },

    async remove(tenantId, id) {
      const tenant = normalizeTenantId(tenantId);
      // SQLite cascades only with foreign keys switched on.
      await query('DELETE FROM mcp_client_server_choices WHERE tenant_id = $1 AND mcp_client_server_id = $2', [tenant, id]);
      return (await query('DELETE FROM mcp_client_servers WHERE tenant_id = $1 AND id = $2', [tenant, id])).count > 0;
    },

    async choices(tenantId, subject) {
      const found = await query(
        'SELECT mcp_client_server_id, is_enabled FROM mcp_client_server_choices WHERE tenant_id = $1 AND subject = $2',
        [normalizeTenantId(tenantId), subject],
      );
      return new Map(found.rows.map((row) => [String(row.mcp_client_server_id), Boolean(row.is_enabled)]));
    },

    async setChoice(tenantId, subject, id, enabled) {
      const key = [normalizeTenantId(tenantId), subject, id];
      if (enabled === null) {
        await query(
          'DELETE FROM mcp_client_server_choices WHERE tenant_id = $1 AND subject = $2 AND mcp_client_server_id = $3',
          key,
        );
        return;
      }
      const at = now();
      await query(
        `INSERT INTO mcp_client_server_choices (tenant_id, subject, mcp_client_server_id, is_enabled, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, subject, mcp_client_server_id)
         DO UPDATE SET is_enabled = excluded.is_enabled, updated_at = excluded.updated_at`,
        [...key, bool(enabled), at, at],
      );
    },

    encrypt: (value) => encryptSecret(value, { env }),

    async assertAddress(raw) {
      try {
        const port = new URL(raw).port;
        const url = assertPublicUrl(raw, { allowedPorts: port ? [80, 443, port] : [80, 443] });
        await resolveTargets(url, { egress, env });
      } catch (error) {
        if (error instanceof SafeFetchError) {
          // A name that does not resolve now is checked again at every call.
          if (error.code === 'dns_failed') return;
          if (error.code === 'blocked_address') {
            throw new PublicError(400, 'blocked_address', 'The address is private or reserved');
          }
        }
        throw new PublicError(400, 'validation_error', 'url must be an http(s) address without credentials or fragment');
      }
    },

    connectWith,

    connect(server) {
      const inner = connectWith({
        url: server.url,
        authHeaderName: server.authHeaderName,
        authHeaderValue: server.encryptedAuthHeaderValue ? decryptSecret(server.encryptedAuthHeaderValue, { env }) : '',
        timeoutMs: server.timeoutMs,
      });
      const allowed = new Set(server.allowedTools);
      const permits = (name: string): boolean => allowed.size === 0 || allowed.has(name);
      return {
        async listTools(params, listOptions) {
          const listed = await inner.listTools(params, listOptions);
          return { ...listed, tools: listed.tools.filter((tool) => permits(tool.name)) };
        },
        async callTool(params, resultSchema, callOptions) {
          if (!permits(params.name)) throw new Error(`Tool "${params.name}" is not allowed for this server`);
          return inner.callTool(params, resultSchema, callOptions);
        },
        close: async () => inner.close?.(),
      };
    },

    async resolveMcpServers(user) {
      const tenantId = normalizeTenantId(user.tenantId);
      const chosen = user.subject ? await registry.choices(tenantId, user.subject) : new Map<string, boolean>();
      const resolved: ResolvedMcpServer[] = [];
      for (const server of await registry.list(tenantId)) {
        if (!server.enabled || !mayUse(server, user)) continue;
        try {
          resolved.push({
            id: server.id,
            name: server.name,
            url: server.url,
            scope: server.scope,
            required: server.scope === 'global_required',
            effectiveDefault: effectiveMcpDefault(server, chosen.get(server.id)),
            allowedTools: [...server.allowedTools],
            timeoutMs: server.timeoutMs,
            client: registry.connect(server),
          });
        } catch (error) {
          // One unreadable server must not take the others from the session.
          options.onError?.(error, { serverId: server.id });
        }
      }
      return resolved;
    },
  };
  return registry;
}
