/**
 * Web-Standard HTTP handlers for the Settings Assistant
 * (`@agent-fabric/core/agent`):
 * - `POST /api/assistant/chat` (SSE stream via `agent/sse.ts`)
 * - `POST /api/assistant/proposals/{id}/apply`
 * - `POST /api/assistant/proposals/{id}/reject`
 *
 * For admins and, with `service` set, holders of a right covering
 * `<service>:config:write` (session cookie or API key). Proposals belong to the caller,
 * expire after 15 minutes, are refused if any target setting changed meanwhile,
 * and apply changes through `applySettingsChanges` (same path as `PATCH /api/settings`)
 * with an audit row. Decisions are recorded in `af_agent_decisions`.
 */

import { assertModelRoles, type AgentModelRoles } from './piiRun.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createActor, normalizeTenantId, type Actor } from '../auth/actor.js';
import { writeAuditLog, type AuditEntryInput, type AuditStore } from '../auth/audit.js';
import { assertCsrf, type CsrfConfig } from '../auth/csrf.js';
import { isPlainObject } from '../auth/util.js';
import type { ConfigManager } from '../config/manager.js';
import type { SettingType, SettingsSchema } from '../config/schema.js';
import { applySettingsChanges } from '../config/settingsRoutes.js';
import { mayConfigureService } from '../contract/rights.js';
import type { DbClient } from '../db/client.js';
import type { McpServerRegistry } from '../mcp/serverRegistry.js';
import { readJsonWithLimit } from '../ops/bodyLimit.js';
import { apiError } from '../ops/errors.js';
import type { OpenApiRoute } from '../ops/openapi.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { json } from '../ops/response.js';
import { MCP_TOOLS_INSTRUCTIONS, openAssistantMcpTools, whenBodyEnds, type AssistantMcpTools } from './assistantMcp.js';
import { createBuiltInAgentRegistry } from './definitions.js';
import {
  NoModelForRoleError,
  SETTINGS_AGENT_DEFINITION,
  SETTINGS_AGENT_KEY,
  SETTINGS_AGENT_VERSION,
  createSettingsAgent,
  publicSettingStringValue,
  redactKnownSecrets,
  type SettingsAgentDiff,
  type SettingsAgentProposal,
} from './settingsAgent.js';
import { paragraphsAroundTools } from './paragraphs.js';
import { createSseResponse } from './sse.js';
import type { AgentRunnerConfig } from './types.js';

const DEFAULT_BASE_PATH = '/api/assistant';
const DEFAULT_PROPOSAL_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_AGENT_DECISION_RETENTION_DAYS = 90;
export const AGENT_DECISION_RETENTION_SETTING_KEY = 'agent.decisions.retentionDays';
const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;
const SERVICE_UNAVAILABLE = 'Assistant service unavailable';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AssistantRouteAction = 'chat' | 'apply' | 'reject';

export type AssistantAuthorize = (
  request: Request,
  action: AssistantRouteAction,
) => Promise<Actor | Response | boolean | null> | Actor | Response | boolean | null;

export interface AssistantRoutesOptions {
  db: DbClient;
  schema: SettingsSchema;
  manager: ConfigManager;
  modelRoles: AgentModelRoles;
  authorize: AssistantAuthorize;
  audit: AuditStore | ((input: AuditEntryInput) => Promise<unknown> | unknown);
  modelRole?: string;
  env?: NodeJS.ProcessEnv;
  additionalInstructions?: string;
  /**
   * Short lower-case service name. When given, a right covering
   * `<service>:config:write` is enough, as is the admin right.
   */
  service?: string;
  /**
   * The saved MCP servers (`createMcpServerRegistry`). When given, each chat gets
   * the tools of the servers the signed-in person may use and has on, as far as
   * a server declares them read-only.
   */
  mcpServers?: McpServerRegistry;
  basePath?: string;
  csrf?: CsrfConfig | false;
  maxBodyBytes?: number;
  /** Called with the caller just before a model runs; a thrown `PublicError` (e.g. `429`) is the answer. */
  beforeModelCall?: (actor: Actor) => Promise<void> | void;
  proposalTtlMs?: number;
  retentionDays?: number;
  now?: () => Date;
  onError?: (error: unknown, context: { step: AssistantRouteAction }) => void;
}

export interface AssistantHandlers {
  chat(request: Request): Promise<Response>;
  applyProposal(request: Request, id: string): Promise<Response>;
  rejectProposal(request: Request, id: string): Promise<Response>;
}

interface DecisionRow {
  id: string;
  tenant_id: string;
  agent: string;
  version: number;
  subject: string;
  input: string;
  proposal: unknown;
  status: string;
  decided_by: string | null;
  decided_at: Date | number | null;
  expires_at: Date | number | null;
  created_at: Date | number;
  updated_at: Date | number;
}

interface StoredProposal {
  summary?: string;
  diffs: SettingsAgentDiff[];
}

const invalid = (message: string): Response =>
  apiError(400, 'validation_error', message, { headers: NO_STORE_HEADERS });

function report(options: AssistantRoutesOptions, error: unknown, step: AssistantRouteAction): void {
  try {
    options.onError?.(error, { step });
  } catch {
    // A failing onError hook must not alter the response.
  }
}

function errorResponse(options: AssistantRoutesOptions, error: unknown, step: AssistantRouteAction): Response {
  report(options, error, step);
  if (isPublicError(error)) {
    return apiError(error.status, error.code, error.message, {
      retryAfter: error.retryAfter,
      headers: NO_STORE_HEADERS,
    });
  }
  return apiError(503, 'service_unavailable', SERVICE_UNAVAILABLE, { headers: NO_STORE_HEADERS });
}

async function authorizeAdmin(
  request: Request,
  options: AssistantRoutesOptions,
  action: AssistantRouteAction,
): Promise<Actor | Response> {
  const result = await options.authorize(request, action);
  if (result instanceof Response) return result;
  if (result === null || result === undefined) {
    return apiError(401, 'unauthorized', 'Authentication required', { headers: NO_STORE_HEADERS });
  }
  const actor = result === true ? createActor({ subject: 'admin', roles: ['admin'] }) : result || null;
  return actor !== null && mayConfigureService(actor, options.service)
    ? actor
    : apiError(403, 'forbidden', 'Admin right required', { headers: NO_STORE_HEADERS });
}

function toEpochMs(value: Date | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.getTime() : Number(value);
}

function parseStoredProposal(raw: unknown): StoredProposal | null {
  if (raw === null || raw === undefined) return null;
  const obj = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  if (!isPlainObject(obj) || !Array.isArray(obj.diffs)) return null;
  return obj as unknown as StoredProposal;
}

function toTypedSettingValue(type: SettingType, after: string): unknown {
  switch (type) {
    case 'boolean':
      return ['1', 'true', 'yes', 'on'].includes(after.trim().toLowerCase());
    case 'int':
    case 'number':
      return Number(after.trim());
    case 'json':
    case 'document':
      return JSON.parse(after) as unknown;
    default:
      return after;
  }
}

async function insertDecision(
  db: DbClient,
  row: {
    id: string;
    tenantId: string;
    agent: string;
    version: number;
    subject: string;
    input: string;
    proposal: StoredProposal | null;
    status: 'none' | 'pending';
    expiresAt: Date | null;
    now: Date;
  },
): Promise<void> {
  if (db.backend === 'postgres') {
    await db.pool.query(
      `INSERT INTO af_agent_decisions
        (id, tenant_id, agent, version, subject, input, proposal, status, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $10)`,
      [
        row.id,
        row.tenantId,
        row.agent,
        row.version,
        row.subject,
        row.input,
        row.proposal ? JSON.stringify(row.proposal) : null,
        row.status,
        row.expiresAt,
        row.now,
      ],
    );
    return;
  }
  const nowMs = row.now.getTime();
  db.sqlite
    .prepare(
      `INSERT INTO af_agent_decisions
        (id, tenant_id, agent, version, subject, input, proposal, status, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.tenantId,
      row.agent,
      row.version,
      row.subject,
      row.input,
      row.proposal ? JSON.stringify(row.proposal) : null,
      row.status,
      row.expiresAt ? row.expiresAt.getTime() : null,
      nowMs,
      nowMs,
    );
}

async function findDecision(db: DbClient, id: string, tenantId: string): Promise<DecisionRow | null> {
  if (!UUID_RE.test(id)) return null;
  if (db.backend === 'postgres') {
    const res = await db.pool.query<DecisionRow>(
      `SELECT * FROM af_agent_decisions WHERE id = $1 AND tenant_id = $2`,
      [id, tenantId],
    );
    return res.rows[0] ?? null;
  }
  const row = db.sqlite
    .prepare<[string, string], DecisionRow>(
      `SELECT * FROM af_agent_decisions WHERE id = ? AND tenant_id = ?`,
    )
    .get(id, tenantId);
  return row ?? null;
}

async function updateDecisionStatus(
  db: DbClient,
  id: string,
  status: 'applied' | 'rejected' | 'expired',
  decidedBy: string | null,
  now: Date,
): Promise<void> {
  if (db.backend === 'postgres') {
    await db.pool.query(
      `UPDATE af_agent_decisions
       SET status = $1, decided_by = $2, decided_at = $3, updated_at = $4
       WHERE id = $5`,
      [status, decidedBy, decidedBy ? now : null, now, id],
    );
    return;
  }
  const nowMs = now.getTime();
  db.sqlite
    .prepare(
      `UPDATE af_agent_decisions
       SET status = ?, decided_by = ?, decided_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(status, decidedBy, decidedBy ? nowMs : null, nowMs, id);
}

/** Deletes `af_agent_decisions` rows older than `retentionDays` (defaults to 90). */
export async function pruneAgentDecisions(
  db: DbClient,
  options: { retentionDays?: number; now?: () => Date } = {},
): Promise<number> {
  const retentionDays = options.retentionDays ?? DEFAULT_AGENT_DECISION_RETENTION_DAYS;
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
  const now = options.now?.() ?? new Date();
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  if (db.backend === 'postgres') {
    const res = await db.pool.query(`DELETE FROM af_agent_decisions WHERE created_at < $1`, [cutoff]);
    return res.rowCount ?? 0;
  }
  const info = db.sqlite.prepare(`DELETE FROM af_agent_decisions WHERE created_at < ?`).run(cutoff.getTime());
  return info.changes;
}

function resolveRetentionDays(options: AssistantRoutesOptions): number {
  if (options.retentionDays !== undefined) return options.retentionDays;
  const raw = options.manager.get(AGENT_DECISION_RETENTION_SETTING_KEY);
  const parsed = raw !== undefined ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AGENT_DECISION_RETENTION_DAYS;
}

async function handleChat(request: Request, options: AssistantRoutesOptions): Promise<Response> {
  let mcp: AssistantMcpTools | undefined;
  const refuse = (response: Response): Response => {
    mcp?.close();
    return response;
  };
  try {
    const actor = await authorizeAdmin(request, options, 'chat');
    if (actor instanceof Response) return actor;
    if (options.csrf !== false) assertCsrf(request, options.csrf ?? {});
    const body = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes });
    if (!isPlainObject(body) || typeof body.input !== 'string' || body.input.trim() === '') {
      return invalid('Request body must be a JSON object with a non-empty "input" string');
    }

    await options.manager.load();
    // What an admin saved in Settings > Agents.
    const saved = createBuiltInAgentRegistry({
      agents: [SETTINGS_AGENT_DEFINITION],
      settings: options.manager,
    }).getState(SETTINGS_AGENT_KEY);
    if (!saved.enabled) {
      return apiError(409, 'agent_disabled', 'The assistant is turned off. Turn it on in Settings > Agents.', {
        headers: NO_STORE_HEADERS,
      });
    }
    const tenantId = normalizeTenantId(actor.tenantId);
    const subject = actor.subject ?? 'admin';
    const nowFn = options.now ?? (() => new Date());
    const safeInput = redactKnownSecrets(options.schema, options.manager, body.input.trim());

    // Before any server is called: a refused message costs nothing.
    await options.beforeModelCall?.(actor);

    // Without a model the request is refused below, so no server is called.
    if (options.mcpServers && options.modelRoles.resolveRole(options.modelRole ?? SETTINGS_AGENT_DEFINITION.modelRole)) {
      mcp = await openAssistantMcpTools(options.mcpServers, actor, {
        signal: request.signal,
        onError: (error) => report(options, error, 'chat'),
      });
    }

    const agent = createSettingsAgent({
      schema: options.schema,
      manager: options.manager,
      modelRoles: options.modelRoles,
      modelRole: options.modelRole,
      env: options.env,
      additionalInstructions: [
        options.additionalInstructions,
        saved.additionalInstructions,
        mcp?.tools.length ? MCP_TOOLS_INSTRUCTIONS : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      ...(mcp?.tools.length ? { mcpTools: mcp.tools } : {}),
      tenantId,
      onError: options.onError as AgentRunnerConfig['onError'],
    });

    // Check model availability before opening the SSE stream so 409 is returned as HTTP status.
    let agentStream;
    try {
      agentStream = agent.stream(safeInput, { signal: request.signal });
    } catch (err) {
      if (err instanceof NoModelForRoleError || isPublicError(err)) {
        return refuse(errorResponse(options, err, 'chat'));
      }
      throw err;
    }

    const proposalTtlMs = options.proposalTtlMs ?? DEFAULT_PROPOSAL_TTL_MS;
    const sseFrames = (async function* () {
      let latestProposal: StoredProposal | null = null;
      let hadError = false;
      const paragraphs = paragraphsAroundTools();

      for await (const event of agentStream) {
        if (event.type === 'tool_result' && event.name === 'propose_config_diff' && event.ok && event.output) {
          try {
            const parsed = JSON.parse(event.output) as SettingsAgentProposal;
            if (Array.isArray(parsed.diffs) && parsed.diffs.length > 0) {
              latestProposal = {
                ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
                diffs: parsed.diffs,
              };
            }
          } catch {
            // Ignore malformed tool output
          }
        }
        if (event.type === 'error') {
          hadError = true;
        }
        if (event.type === 'done' && !hadError) {
          const createdAt = nowFn();
          const decisionId = randomUUID();
          const expiresAt = latestProposal ? new Date(createdAt.getTime() + proposalTtlMs) : null;
          await insertDecision(options.db, {
            id: decisionId,
            tenantId,
            agent: SETTINGS_AGENT_KEY,
            version: SETTINGS_AGENT_VERSION,
            subject,
            input: safeInput,
            proposal: latestProposal,
            status: latestProposal ? 'pending' : 'none',
            expiresAt,
            now: createdAt,
          });
          // Best-effort retention cleanup.
          await pruneAgentDecisions(options.db, {
            retentionDays: resolveRetentionDays(options),
            now: nowFn,
          }).catch(() => undefined);

          if (latestProposal && expiresAt) {
            yield {
              event: 'proposal',
              data: JSON.stringify({
                id: decisionId,
                expiresAt: expiresAt.toISOString(),
                ...latestProposal,
              }),
            };
          }
        }
        yield { event: event.type, data: JSON.stringify(paragraphs(event)) };
      }
    })();

    const response = createSseResponse(sseFrames, { signal: request.signal });
    return mcp ? whenBodyEnds(response, mcp.close) : response;
  } catch (error) {
    mcp?.close();
    if (error instanceof Error && error.message) {
      const resolved = isPublicError(error) ? error : null;
      if (resolved) return errorResponse(options, resolved, 'chat');
    }
    return errorResponse(options, error, 'chat');
  }
}

async function loadOwnedPendingDecision(
  request: Request,
  id: string,
  options: AssistantRoutesOptions,
  action: 'apply' | 'reject',
): Promise<{ actor: Actor; row: DecisionRow; proposal: StoredProposal } | Response> {
  const actor = await authorizeAdmin(request, options, action);
  if (actor instanceof Response) return actor;
  if (options.csrf !== false) assertCsrf(request, options.csrf ?? {});

  const tenantId = normalizeTenantId(actor.tenantId);
  const row = await findDecision(options.db, id, tenantId);
  const proposal = row ? parseStoredProposal(row.proposal) : null;
  if (!row || !proposal) {
    return apiError(404, 'not_found', 'Proposal not found', { headers: NO_STORE_HEADERS });
  }
  if (row.subject !== (actor.subject ?? '')) {
    return apiError(403, 'forbidden', 'This proposal belongs to another user', { headers: NO_STORE_HEADERS });
  }
  const now = (options.now ?? (() => new Date()))();
  const expiresAtMs = toEpochMs(row.expires_at);
  if (row.status === 'expired' || (row.status === 'pending' && expiresAtMs !== null && now.getTime() >= expiresAtMs)) {
    if (row.status === 'pending') {
      await updateDecisionStatus(options.db, row.id, 'expired', null, now);
    }
    return apiError(410, 'proposal_expired', 'Proposal has expired', { headers: NO_STORE_HEADERS });
  }
  if (row.status !== 'pending') {
    return apiError(409, 'proposal_already_decided', `Proposal has already been ${row.status}`, {
      headers: NO_STORE_HEADERS,
    });
  }
  return { actor, row, proposal };
}

/** The administrator's answer to a proposal; a failed write does not undo the decision. */
async function recordDecision(
  options: AssistantRoutesOptions,
  actor: Actor,
  id: string,
  decision: 'approve' | 'reject',
  proposal: StoredProposal,
): Promise<void> {
  const entry: AuditEntryInput = {
    actor: actor.subject ?? null,
    authMethod: actor.authMethod ?? null,
    tenantId: normalizeTenantId(actor.tenantId),
    resourceType: 'assistant_proposal',
    resourceId: id,
    action: `assistant_proposal.${decision}`,
    summary: `${decision === 'approve' ? 'Applied' : 'Rejected'} a proposal of the assistant`,
    detail: { keys: proposal.diffs.map((diff) => diff.key) },
  };
  try {
    if (typeof options.audit === 'function') await options.audit(entry);
    else await writeAuditLog(entry, { store: options.audit, now: options.now });
  } catch (error) {
    report(options, error, decision === 'approve' ? 'apply' : 'reject');
  }
}

async function handleApply(request: Request, id: string, options: AssistantRoutesOptions): Promise<Response> {
  try {
    const loaded = await loadOwnedPendingDecision(request, id, options, 'apply');
    if (loaded instanceof Response) return loaded;
    const { actor, row, proposal } = loaded;
    const now = (options.now ?? (() => new Date()))();

    const patchBody: Record<string, unknown> = {};
    for (const diff of proposal.diffs) {
      if (!options.schema.has(diff.key)) {
        return invalid(`Unknown setting "${diff.key}"`);
      }
      const field = options.schema.get(diff.key)!;
      if (field.secret || options.manager.isSecret(diff.key)) {
        return apiError(400, 'validation_error', `Secret setting "${diff.key}" cannot be applied via proposal`, {
          headers: NO_STORE_HEADERS,
        });
      }
      patchBody[diff.key] = diff.action === 'delete' ? null : toTypedSettingValue(field.type, diff.after);
    }

    const res = await applySettingsChanges(
      {
        schema: options.schema,
        manager: options.manager,
        audit: options.audit,
        env: options.env,
        now: options.now,
        onError: (err) => report(options, err, 'apply'),
      },
      actor,
      patchBody,
      () => {
        for (const diff of proposal.diffs) {
          const current = publicSettingStringValue(options.schema, options.manager, diff.key);
          if (current !== diff.before) {
            return apiError(
              409,
              'proposal_conflict',
              `Setting "${diff.key}" changed since this proposal was created`,
              { headers: NO_STORE_HEADERS },
            );
          }
        }
        return undefined;
      },
    );

    if (res.status >= 200 && res.status < 300) {
      await updateDecisionStatus(options.db, row.id, 'applied', actor.subject ?? 'admin', now);
      await recordDecision(options, actor, row.id, 'approve', proposal);
    }
    return res;
  } catch (error) {
    return errorResponse(options, error, 'apply');
  }
}

async function handleReject(request: Request, id: string, options: AssistantRoutesOptions): Promise<Response> {
  try {
    const loaded = await loadOwnedPendingDecision(request, id, options, 'reject');
    if (loaded instanceof Response) return loaded;
    const { actor, row, proposal } = loaded;
    const now = (options.now ?? (() => new Date()))();
    await updateDecisionStatus(options.db, row.id, 'rejected', actor.subject ?? 'admin', now);
    await recordDecision(options, actor, row.id, 'reject', proposal);
    return json({ id: row.id, status: 'rejected' }, 200, NO_STORE_HEADERS);
  } catch (error) {
    return errorResponse(options, error, 'reject');
  }
}

export function createAssistantHandlers(options: AssistantRoutesOptions): AssistantHandlers {
  assertModelRoles('createAssistantHandlers', options.modelRoles);
  return {
    chat: (request) => handleChat(request, options),
    applyProposal: (request, id) => handleApply(request, id, options),
    rejectProposal: (request, id) => handleReject(request, id, options),
  };
}

/** Web-Standard router for `/api/assistant/chat`, `/proposals/{id}/apply`, and `/proposals/{id}/reject`. */
export function createAssistantRoutes(options: AssistantRoutesOptions): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const handlers = createAssistantHandlers(options);
  return async (request) => {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
    if (pathname === `${basePath}/chat`) {
      if (request.method !== 'POST') {
        return apiError(405, 'method_not_allowed', 'Method not allowed', { headers: { allow: 'POST' } });
      }
      return handlers.chat(request);
    }
    const proposalPrefix = `${basePath}/proposals/`;
    if (pathname.startsWith(proposalPrefix)) {
      const rest = pathname.slice(proposalPrefix.length);
      const match = /^([^/]+)\/(apply|reject)$/.exec(rest);
      if (match) {
        if (request.method !== 'POST') {
          return apiError(405, 'method_not_allowed', 'Method not allowed', { headers: { allow: 'POST' } });
        }
        let id: string;
        try {
          id = decodeURIComponent(match[1]!);
        } catch {
          return apiError(404, 'not_found', 'Not found', { headers: NO_STORE_HEADERS });
        }
        return match[2] === 'apply'
          ? handlers.applyProposal(request, id)
          : handlers.rejectProposal(request, id);
      }
    }
    return apiError(404, 'not_found', 'Not found', { headers: NO_STORE_HEADERS });
  };
}

export interface AssistantOpenApiOptions {
  basePath?: string;
  cookieSecuritySchemeName?: string;
  bearerSecuritySchemeName?: string;
}

/** OpenAPI descriptions for {@link createAssistantRoutes}. */
export function buildAssistantOpenApiRoutes(options: AssistantOpenApiOptions = {}): OpenApiRoute[] {
  const basePath = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const security = [
    { [options.bearerSecuritySchemeName?.trim() || 'bearerAuth']: [] },
    { [options.cookieSecuritySchemeName?.trim() || 'cookieAuth']: [] },
  ];
  const errorSchema = z.object({ error: z.string(), message: z.string().optional(), requestId: z.string().optional() });
  const idParams = z.object({ id: z.string() });
  const refusals = (...codes: Array<[number, string]>) =>
    Object.fromEntries(codes.map(([status, description]) => [status, { description, schema: errorSchema }]));
  const common: Array<[number, string]> = [[401, 'Unauthorized'], [403, 'Forbidden'], [503, 'Service Unavailable']];

  return [
    {
      method: 'POST',
      path: `${basePath}/chat`,
      operationId: 'assistantChat',
      summary: 'Stream a settings assistant response and any proposed config diff (admins only)',
      tags: ['Assistant'],
      security,
      requestBody: z.object({ input: z.string().min(1) }),
      responses: {
        200: { description: 'SSE stream of agent events and optional proposal event', contentType: 'text/event-stream', schema: z.string() },
        ...refusals(...common, [400, 'Bad Request'], [409, 'No model configured for role, or the agent is turned off']),
      },
    },
    {
      method: 'POST',
      path: `${basePath}/proposals/{id}/apply`,
      operationId: 'applyAssistantProposal',
      summary: 'Apply a pending settings proposal created by the caller (admins only)',
      tags: ['Assistant'],
      security,
      params: idParams,
      responses: {
        200: { description: 'Settings updated', schema: z.record(z.string(), z.unknown()) },
        ...refusals(...common, [400, 'Bad Request'], [404, 'Not Found'], [409, 'Conflict'], [410, 'Expired']),
      },
    },
    {
      method: 'POST',
      path: `${basePath}/proposals/{id}/reject`,
      operationId: 'rejectAssistantProposal',
      summary: 'Reject a pending settings proposal created by the caller (admins only)',
      tags: ['Assistant'],
      security,
      params: idParams,
      responses: {
        200: { description: 'Proposal rejected', schema: z.object({ id: z.string(), status: z.literal('rejected') }) },
        ...refusals(...common, [404, 'Not Found'], [409, 'Conflict'], [410, 'Expired']),
      },
    },
  ];
}
