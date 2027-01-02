/**
 * Web-Standard HTTP handlers for the Data agent (`@agent-fabric/core/agent`):
 * - `POST /api/data-agent/chat` (SSE stream via `agent/sse.ts`)
 * - `POST /api/data-agent/actions/{id}/confirm`
 * - `POST /api/data-agent/actions/{id}/reject`
 *
 * A pending action that changes or deletes data belongs to the caller who asked,
 * is stored in `af_agent_decisions`, expires after 15 minutes, and is confirmed
 * only by the same actor, once, with the actor's current rights checked again.
 * Confirm and reject write an audit row.
 */

import { assertModelRoles, type AgentRoutesModelRoles } from './piiRun.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createActor, normalizeTenantId, type Actor } from '../auth/actor.js';
import { writeAuditLog, type AuditEntryInput, type AuditStore } from '../auth/audit.js';
import { assertCsrf, type CsrfConfig } from '../auth/csrf.js';
import { isPlainObject } from '../auth/util.js';
import type { DbClient } from '../db/client.js';
import { readJsonWithLimit } from '../ops/bodyLimit.js';
import { apiError } from '../ops/errors.js';
import { redactSensitiveFields } from '../ops/logger.js';
import type { OpenApiRoute } from '../ops/openapi.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { json } from '../ops/response.js';
import {
  AGENT_DECISION_RETENTION_SETTING_KEY,
  DEFAULT_AGENT_DECISION_RETENTION_DAYS,
  pruneAgentDecisions,
} from './assistantRoutes.js';
import {
  createBuiltInAgentRegistry,
  type AgentDefinitionSettingsStore,
  type BuiltInAgentState,
} from './definitions.js';
import {
  DATA_AGENT_DEFINITION,
  DATA_AGENT_KEY,
  DATA_AGENT_VERSION,
  DEFAULT_DATA_AGENT_ACTION_TTL_MS,
  actorCoversRight,
  createDataAgent,
  type DataAgentActor,
  type DataAgentConfirmedAction,
} from './dataAgent.js';
import { NoModelForRoleError } from './settingsAgent.js';
import { rankKnowledgeEntries, withOneGuardAnswer } from './knowledgeRerank.js';
import { paragraphsAroundTools } from './paragraphs.js';
import { toToolActor } from './runner.js';
import { createSseResponse, resolvePublicAgentError } from './sse.js';
import type { AgentSkill, AgentTool, ChatMessage } from './types.js';

const DEFAULT_BASE_PATH = '/api/data-agent';
export { DEFAULT_DATA_AGENT_ACTION_TTL_MS };
const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;
const SERVICE_UNAVAILABLE = 'Data agent service unavailable';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DataAgentRouteAction = 'chat' | 'confirm' | 'reject';

export type DataAgentAuthorize = (
  request: Request,
  action: DataAgentRouteAction,
) => Promise<Actor | Response | boolean | null> | Actor | Response | boolean | null;

export interface DataAgentRoutesOptions {
  db: DbClient;
  service: string;
  tools: readonly AgentTool[];
  modelRoles: AgentRoutesModelRoles;
  authorize: DataAgentAuthorize;
  audit: AuditStore | ((input: AuditEntryInput) => Promise<unknown> | unknown);
  modelRole?: string;
  knowledge?: readonly AgentSkill[];
  additionalInstructions?: string;
  /**
   * Store behind Settings > Agents. When given, a data agent turned off there
   * refuses chat and confirm, and its saved additional instructions are used.
   */
  agentSettings?: AgentDefinitionSettingsStore;
  /** Defaults to `<service>:data:read`. */
  requiredRight?: string;
  basePath?: string;
  csrf?: CsrfConfig | false;
  maxBodyBytes?: number;
  /** Called with the caller just before a model runs; a thrown `PublicError` (e.g. `429`) is the answer. */
  beforeModelCall?: (actor: Actor) => Promise<void> | void;
  actionTtlMs?: number;
  /** Overrides the saved `agent.decisions.retentionDays`. Without it and `agentSettings`, nothing is pruned. */
  retentionDays?: number;
  now?: () => Date;
  onError?: (error: unknown, context: { step: DataAgentRouteAction }) => void;
}

export interface DataAgentHandlers {
  chat(request: Request): Promise<Response>;
  confirmAction(request: Request, id: string): Promise<Response>;
  rejectAction(request: Request, id: string): Promise<Response>;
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

interface StoredAction {
  tool: string;
  args: unknown;
  right: string;
  service?: string;
}

interface PendingSpec {
  id: string;
  tool: string;
  args: unknown;
}

const invalid = (message: string): Response =>
  apiError(400, 'validation_error', message, { headers: NO_STORE_HEADERS });

function report(options: DataAgentRoutesOptions, error: unknown, step: DataAgentRouteAction): void {
  try {
    options.onError?.(error, { step });
  } catch {
    // A failing onError hook must not alter the response.
  }
}

function errorResponse(options: DataAgentRoutesOptions, error: unknown, step: DataAgentRouteAction): Response {
  report(options, error, step);
  if (isPublicError(error)) {
    return apiError(error.status, error.code, error.message, {
      retryAfter: error.retryAfter,
      headers: NO_STORE_HEADERS,
    });
  }
  return apiError(503, 'service_unavailable', SERVICE_UNAVAILABLE, { headers: NO_STORE_HEADERS });
}

async function authorizeActor(
  request: Request,
  options: DataAgentRoutesOptions,
  action: DataAgentRouteAction,
): Promise<Actor | Response> {
  const result = await options.authorize(request, action);
  if (result instanceof Response) return result;
  if (result === null || result === undefined || result === false) {
    return apiError(401, 'unauthorized', 'Authentication required', { headers: NO_STORE_HEADERS });
  }
  return result === true ? createActor({ subject: 'admin', roles: ['admin'] }) : result;
}

function toEpochMs(value: Date | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.getTime() : Number(value);
}

function parseStoredAction(raw: unknown): StoredAction | null {
  if (raw === null || raw === undefined) return null;
  let obj: unknown;
  try {
    obj = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  } catch {
    return null;
  }
  if (!isPlainObject(obj) || typeof obj.tool !== 'string' || typeof obj.right !== 'string' || !('args' in obj)) {
    return null;
  }
  return {
    tool: obj.tool,
    args: obj.args,
    right: obj.right,
    ...(typeof obj.service === 'string' ? { service: obj.service } : {}),
  };
}

function toolRightMap(tools: readonly AgentTool[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const tool of tools) {
    const name = typeof tool.name === 'string' ? tool.name.trim() : '';
    if (name !== '' && typeof tool.right === 'string') map.set(name, tool.right.trim());
  }
  return map;
}

/** What an admin saved for the data agent in Settings > Agents. */
async function savedAgentState(options: DataAgentRoutesOptions): Promise<BuiltInAgentState> {
  await options.agentSettings?.load?.();
  return createBuiltInAgentRegistry({
    agents: [DATA_AGENT_DEFINITION],
    ...(options.agentSettings ? { settings: options.agentSettings } : {}),
  }).getState(DATA_AGENT_KEY);
}

/**
 * Deletes old decision rows. The period is the `retentionDays` option, else the
 * saved `agent.decisions.retentionDays` (90 when none is saved). Nothing is
 * deleted when the saved value cannot be read or is not a positive number.
 */
async function pruneDecisions(options: DataAgentRoutesOptions, now: () => Date): Promise<void> {
  let retentionDays = options.retentionDays;
  if (retentionDays === undefined) {
    if (!options.agentSettings) return;
    await options.agentSettings.load?.();
    const raw = options.agentSettings.get(AGENT_DECISION_RETENTION_SETTING_KEY);
    retentionDays = raw === undefined ? DEFAULT_AGENT_DECISION_RETENTION_DAYS : Number(raw);
  }
  await pruneAgentDecisions(options.db, { retentionDays, now });
}

const disabled = (): Response =>
  apiError(409, 'agent_disabled', 'The data agent is turned off. Turn it on in Settings > Agents.', {
    headers: NO_STORE_HEADERS,
  });

async function insertDecision(
  db: DbClient,
  row: {
    id: string;
    tenantId: string;
    agent: string;
    version: number;
    subject: string;
    input: string;
    proposal: StoredAction | null;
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

async function claimPendingDecision(
  db: DbClient,
  row: { id: string; tenantId: string; subject: string },
  status: 'applied' | 'rejected',
  decidedBy: string,
  now: Date,
): Promise<boolean> {
  if (db.backend === 'postgres') {
    const res = await db.pool.query(
      `UPDATE af_agent_decisions
       SET status = $1, decided_by = $2, decided_at = $3, updated_at = $4
       WHERE id = $5 AND tenant_id = $6 AND subject = $7 AND status = 'pending'`,
      [status, decidedBy, now, now, row.id, row.tenantId, row.subject],
    );
    return (res.rowCount ?? 0) === 1;
  }
  const nowMs = now.getTime();
  const info = db.sqlite
    .prepare(
      `UPDATE af_agent_decisions
       SET status = ?, decided_by = ?, decided_at = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND subject = ? AND status = 'pending'`,
    )
    .run(status, decidedBy, nowMs, nowMs, row.id, row.tenantId, row.subject);
  return info.changes === 1;
}

async function expirePendingDecision(db: DbClient, id: string, now: Date): Promise<void> {
  if (db.backend === 'postgres') {
    await db.pool.query(
      `UPDATE af_agent_decisions SET status = 'expired', updated_at = $1
       WHERE id = $2 AND status = 'pending'`,
      [now, id],
    );
    return;
  }
  db.sqlite
    .prepare(`UPDATE af_agent_decisions SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'`)
    .run(now.getTime(), id);
}

function toDataAgentActor(actor: Actor, tenantId: string): DataAgentActor {
  return {
    subject: actor.subject ?? '',
    tenantId,
    ...(actor.roles ? { roles: actor.roles } : {}),
    ...(actor.scopes ? { scopes: actor.scopes } : {}),
    ...(actor.grants ? { grants: actor.grants } : {}),
  };
}

/** The chat handler; `history` (earlier turns) is for in-process callers only, never read from the request. */
export async function handleDataAgentChat(
  request: Request,
  options: DataAgentRoutesOptions,
  history: readonly ChatMessage[] = [],
): Promise<Response> {
  try {
    const actor = await authorizeActor(request, options, 'chat');
    if (actor instanceof Response) return actor;
    const service = options.service;
    const requiredRight = options.requiredRight ?? `${service}:data:read`;
    if (!actorCoversRight(service, toDataAgentActor(actor, normalizeTenantId(actor.tenantId)), requiredRight)) {
      return apiError(403, 'forbidden', `Right ${requiredRight} required`, { headers: NO_STORE_HEADERS });
    }
    if (options.csrf !== false) assertCsrf(request, options.csrf ?? {});
    const body = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes });
    if (!isPlainObject(body) || typeof body.input !== 'string' || body.input.trim() === '') {
      return invalid('Request body must be a JSON object with a non-empty "input" string');
    }

    const tenantId = normalizeTenantId(actor.tenantId);
    const subject = actor.subject ?? '';
    const safeInput = body.input.trim();
    const nowFn = options.now ?? (() => new Date());

    const saved = await savedAgentState(options);
    if (!saved.enabled) return disabled();
    const additionalInstructions = [options.additionalInstructions, saved.additionalInstructions]
      .filter(Boolean)
      .join('\n\n');

    await options.beforeModelCall?.(actor);

    const modelRole = options.modelRole ?? DATA_AGENT_DEFINITION.modelRole;
    const modelRoles = withOneGuardAnswer(options.modelRoles);
    const knowledge =
      options.knowledge && options.knowledge.length >= 2 && modelRoles.resolveRole(modelRole)
        ? await rankKnowledgeEntries(options.knowledge, safeInput, modelRoles, request.signal, history)
        : options.knowledge;

    const agent = createDataAgent({
      service,
      tools: options.tools,
      ...(knowledge ? { knowledge } : {}),
      actor: toDataAgentActor(actor, tenantId),
      modelRoles,
      ...(options.modelRole ? { modelRole: options.modelRole } : {}),
      ...(additionalInstructions ? { additionalInstructions } : {}),
      tenantId,
      onError: (error) => report(options, error, 'chat'),
    });

    let agentStream;
    try {
      const agentInput = history.length
        ? { messages: [...history, { role: 'user' as const, content: safeInput }] }
        : safeInput;
      agentStream = agent.stream(agentInput, { signal: request.signal });
    } catch (err) {
      if (err instanceof NoModelForRoleError || isPublicError(err)) {
        return errorResponse(options, err, 'chat');
      }
      throw err;
    }

    const ttlMs = options.actionTtlMs ?? DEFAULT_DATA_AGENT_ACTION_TTL_MS;
    const rights = toolRightMap(options.tools);
    const needsConfirmation = (name: string): boolean =>
      options.tools.some((tool) => tool.name.trim() === name &&
        (tool.destructive === true || tool.right?.trim().endsWith(':delete')));
    const unreadableArguments = () => {
      const message = 'The action could not be prepared: its arguments were cut off or unreadable.';
      report(options, new Error(message), 'chat');
      return { event: 'error', data: JSON.stringify({ type: 'error', error: message, finishReason: 'error' }) };
    };
    const sseFrames = (async function* () {
      const pendingSpecs: PendingSpec[] = [];
      let hadError = false;
      const paragraphs = paragraphsAroundTools();

      for await (const event of agentStream) {
        // The runner passes arguments it cannot parse through as the raw string.
        if (event.type === 'tool_call' && typeof event.arguments === 'string' && needsConfirmation(event.name)) {
          yield unreadableArguments();
          return;
        }
        if (event.type === 'tool_result' && event.ok) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(event.output ?? '');
          } catch {
            // Ignore tool output that is not JSON.
          }
          if (needsConfirmation(event.name)) {
            if (
              isPlainObject(parsed) &&
              parsed.status === 'pending_confirmation' &&
              typeof parsed.actionId === 'string' &&
              UUID_RE.test(parsed.actionId) &&
              parsed.tool === event.name
            ) {
              pendingSpecs.push({ id: parsed.actionId, tool: parsed.tool, args: parsed.args });
            } else {
              // Such a tool only ever returns its pending action, so this one was cut to the result limit.
              yield unreadableArguments();
              return;
            }
          }
        }
        if (event.type === 'error') hadError = true;
        if (event.type === 'done' && !hadError) {
          const createdAt = nowFn();
          if (pendingSpecs.length === 0) {
            await insertDecision(options.db, {
              id: randomUUID(),
              tenantId,
              agent: DATA_AGENT_KEY,
              version: DATA_AGENT_VERSION,
              subject,
              input: safeInput,
              proposal: null,
              status: 'none',
              expiresAt: null,
              now: createdAt,
            });
          }
          for (const spec of pendingSpecs) {
            const expiresAt = new Date(createdAt.getTime() + ttlMs);
            const right = rights.get(spec.tool) ?? `${service}:data:write`;
            await insertDecision(options.db, {
              id: spec.id,
              tenantId,
              agent: DATA_AGENT_KEY,
              version: DATA_AGENT_VERSION,
              subject,
              input: safeInput,
              proposal: { tool: spec.tool, args: spec.args, right, service },
              status: 'pending',
              expiresAt,
              now: createdAt,
            });
            yield {
              event: 'pending_action',
              data: JSON.stringify({
                type: 'pending_action',
                id: spec.id,
                expiresAt: expiresAt.toISOString(),
                tool: spec.tool,
                args: redactSensitiveFields(spec.args),
              }),
            };
          }
          await pruneDecisions(options, nowFn).catch((error: unknown) => report(options, error, 'chat'));
        }
        yield { event: event.type, data: JSON.stringify(paragraphs(event)) };
      }
    })();

    return createSseResponse(sseFrames, { signal: request.signal });
  } catch (error) {
    return errorResponse(options, error, 'chat');
  }
}

interface LoadedPending {
  actor: Actor;
  row: DecisionRow;
  action: StoredAction;
}

async function loadOwnedPendingAction(
  request: Request,
  id: string,
  options: DataAgentRoutesOptions,
  step: 'confirm' | 'reject',
): Promise<LoadedPending | Response> {
  const actor = await authorizeActor(request, options, step);
  if (actor instanceof Response) return actor;
  if (options.csrf !== false) assertCsrf(request, options.csrf ?? {});

  const tenantId = normalizeTenantId(actor.tenantId);
  const row = await findDecision(options.db, id, tenantId);
  const action = row ? parseStoredAction(row.proposal) : null;
  if (!row || !action || row.agent !== DATA_AGENT_KEY || row.version !== DATA_AGENT_VERSION || action.service !== options.service) {
    return apiError(404, 'not_found', 'Pending action not found', { headers: NO_STORE_HEADERS });
  }
  if (!actor.subject) {
    return apiError(403, 'forbidden', 'Deciding an action needs an actor with a subject', {
      headers: NO_STORE_HEADERS,
    });
  }
  if (row.subject !== (actor.subject ?? '')) {
    return apiError(403, 'forbidden', 'This pending action belongs to another user', {
      headers: NO_STORE_HEADERS,
    });
  }
  const now = (options.now ?? (() => new Date()))();
  const expiresAtMs = toEpochMs(row.expires_at);
  if (
    row.status === 'expired' ||
    (row.status === 'pending' && expiresAtMs !== null && now.getTime() >= expiresAtMs)
  ) {
    if (row.status === 'pending') await expirePendingDecision(options.db, row.id, now);
    return apiError(410, 'data_agent_action_expired', 'Pending action has expired', {
      headers: NO_STORE_HEADERS,
    });
  }
  if (row.status !== 'pending') {
    return apiError(409, 'data_agent_action_already_decided', `Pending action has already been ${row.status}`, {
      headers: NO_STORE_HEADERS,
    });
  }
  return { actor, row, action };
}

async function recordDecision(
  options: DataAgentRoutesOptions,
  actor: Actor,
  id: string,
  decision: 'confirm' | 'reject',
  detail: Record<string, unknown>,
): Promise<void> {
  const entry: AuditEntryInput = {
    actor: actor.subject ?? null,
    authMethod: actor.authMethod ?? null,
    tenantId: normalizeTenantId(actor.tenantId),
    resourceType: 'data_agent_action',
    resourceId: id,
    action: `data_agent_action.${decision}`,
    summary: `${decision === 'confirm' ? 'Confirmed' : 'Rejected'} a pending action of the data agent`,
    detail,
  };
  try {
    if (typeof options.audit === 'function') await options.audit(entry);
    else await writeAuditLog(entry, { store: options.audit, now: options.now });
  } catch (error) {
    report(options, error, decision);
  }
}

async function handleConfirm(request: Request, id: string, options: DataAgentRoutesOptions): Promise<Response> {
  try {
    const loaded = await loadOwnedPendingAction(request, id, options, 'confirm');
    if (loaded instanceof Response) return loaded;
    const { actor, row, action } = loaded;
    if (!(await savedAgentState(options)).enabled) return disabled();
    const now = (options.now ?? (() => new Date()))();
    const tenantId = normalizeTenantId(actor.tenantId);
    const requiredRight = options.requiredRight ?? `${options.service}:data:read`;
    const dataActor = toDataAgentActor(actor, tenantId);
    if (
      !actorCoversRight(options.service, dataActor, requiredRight) ||
      !actorCoversRight(options.service, dataActor, action.right)
    ) {
      return apiError(403, 'forbidden', `Right ${action.right} required to confirm this action`, {
        headers: NO_STORE_HEADERS,
      });
    }

    const tool = options.tools.find((one) => (typeof one.name === 'string' ? one.name.trim() : '') === action.tool);
    if (!tool || tool.right?.trim() !== action.right) {
      return apiError(409, 'data_agent_tool_unavailable', 'The tool for this pending action is no longer available', {
        headers: NO_STORE_HEADERS,
      });
    }
    const validation = tool.inputSchema.safeParse(action.args);
    if (!validation.success) {
      return apiError(409, 'data_agent_action_invalid', 'Pending action no longer matches the tool input', {
        headers: NO_STORE_HEADERS,
      });
    }

    const claimed = await claimPendingDecision(
      options.db,
      { id: row.id, tenantId, subject: row.subject },
      'applied',
      actor.subject ?? '',
      now,
    );
    if (!claimed) {
      return apiError(409, 'data_agent_action_already_decided', 'Pending action has already been decided', {
        headers: NO_STORE_HEADERS,
      });
    }

    let confirmed: DataAgentConfirmedAction;
    try {
      const output = await tool.execute(validation.data, {
        signal: new AbortController().signal,
        step: 0,
        toolCallId: `confirm:${row.id}`,
        tenantId,
        actor: toToolActor(dataActor),
      });
      confirmed = { actionId: row.id, tool: action.tool, args: action.args, ok: true, output };
    } catch (error) {
      confirmed = {
        actionId: row.id,
        tool: action.tool,
        args: action.args,
        ok: false,
        error: resolvePublicAgentError(error, {
          onError: (cause) => report(options, cause, 'confirm'),
          context: { source: 'tool', toolName: action.tool },
        }).message,
      };
    }
    await recordDecision(options, actor, row.id, 'confirm', {
      tool: action.tool,
      // Redacted here because an audit function gets the entry as it is.
      args: redactSensitiveFields(action.args),
      ok: confirmed.ok,
      ...(confirmed.error !== undefined ? { error: confirmed.error } : {}),
    });
    return json(confirmed, 200, NO_STORE_HEADERS);
  } catch (error) {
    return errorResponse(options, error, 'confirm');
  }
}

async function handleReject(request: Request, id: string, options: DataAgentRoutesOptions): Promise<Response> {
  try {
    const loaded = await loadOwnedPendingAction(request, id, options, 'reject');
    if (loaded instanceof Response) return loaded;
    const { actor, row, action } = loaded;
    const now = (options.now ?? (() => new Date()))();
    const tenantId = normalizeTenantId(actor.tenantId);
    const claimed = await claimPendingDecision(
      options.db,
      { id: row.id, tenantId, subject: row.subject },
      'rejected',
      actor.subject ?? '',
      now,
    );
    if (!claimed) {
      return apiError(409, 'data_agent_action_already_decided', 'Pending action has already been decided', {
        headers: NO_STORE_HEADERS,
      });
    }
    await recordDecision(options, actor, row.id, 'reject', { tool: action.tool });
    return json({ id: row.id, status: 'rejected' }, 200, NO_STORE_HEADERS);
  } catch (error) {
    return errorResponse(options, error, 'reject');
  }
}

export function createDataAgentHandlers(options: DataAgentRoutesOptions): DataAgentHandlers {
  assertModelRoles('createDataAgentHandlers', options.modelRoles, ['getSlot', 'resolveReranker']);
  return {
    chat: (request) => handleDataAgentChat(request, options),
    confirmAction: (request, id) => handleConfirm(request, id, options),
    rejectAction: (request, id) => handleReject(request, id, options),
  };
}

/** Web-Standard router for the data agent chat, confirm and reject endpoints. */
export function createDataAgentRoutes(options: DataAgentRoutesOptions): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const handlers = createDataAgentHandlers(options);
  return async (request) => {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
    if (pathname === `${basePath}/chat`) {
      if (request.method !== 'POST') {
        return apiError(405, 'method_not_allowed', 'Method not allowed', { headers: { allow: 'POST' } });
      }
      return handlers.chat(request);
    }
    const actionPrefix = `${basePath}/actions/`;
    if (pathname.startsWith(actionPrefix)) {
      const rest = pathname.slice(actionPrefix.length);
      const match = /^([^/]+)\/(confirm|reject)$/.exec(rest);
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
        return match[2] === 'confirm'
          ? handlers.confirmAction(request, id)
          : handlers.rejectAction(request, id);
      }
    }
    return apiError(404, 'not_found', 'Not found', { headers: NO_STORE_HEADERS });
  };
}

export interface DataAgentOpenApiOptions {
  basePath?: string;
  cookieSecuritySchemeName?: string;
  bearerSecuritySchemeName?: string;
}

/** OpenAPI descriptions for {@link createDataAgentRoutes}. */
export function buildDataAgentOpenApiRoutes(options: DataAgentOpenApiOptions = {}): OpenApiRoute[] {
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
      operationId: 'dataAgentChat',
      summary: 'Stream a data agent response and any pending action awaiting confirmation',
      tags: ['Data Agent'],
      security,
      requestBody: z.object({ input: z.string().min(1) }),
      responses: {
        200: {
          description: 'SSE stream of agent events and optional pending_action events',
          contentType: 'text/event-stream',
          schema: z.string(),
        },
        ...refusals(...common, [400, 'Bad Request'], [409, 'No model configured for role, or the agent is turned off']),
      },
    },
    {
      method: 'POST',
      path: `${basePath}/actions/{id}/confirm`,
      operationId: 'confirmDataAgentAction',
      summary: 'Confirm and run a pending data agent action created by the caller',
      tags: ['Data Agent'],
      security,
      params: idParams,
      responses: {
        200: { description: 'Pending action confirmed', schema: z.record(z.string(), z.unknown()) },
        ...refusals(...common, [404, 'Not Found'], [409, 'Conflict'], [410, 'Expired']),
      },
    },
    {
      method: 'POST',
      path: `${basePath}/actions/{id}/reject`,
      operationId: 'rejectDataAgentAction',
      summary: 'Reject a pending data agent action created by the caller',
      tags: ['Data Agent'],
      security,
      params: idParams,
      responses: {
        200: { description: 'Pending action rejected', schema: z.object({ id: z.string(), status: z.literal('rejected') }) },
        ...refusals(...common, [404, 'Not Found'], [409, 'Conflict'], [410, 'Expired']),
      },
    },
  ];
}
