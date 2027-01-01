/**
 * HTTP/MCP contract checks for `af-verify` (docs/ARCHITECTURE.md §3).
 *
 * Verifies a running service exposes the normalized contract:
 * - `GET /api/health` → `200` with `status: "ok"`.
 * - `GET /api/ready`  → `200` with `status: "ready"`.
 * - `POST /api/mcp` without a token → `401` + `WWW-Authenticate: Bearer`.
 * - `GET /api/mcp` → `405` with `Allow: POST`.
 * - `skill://index.json` via MCP when a bearer token is supplied.
 *
 * `contractProbes` holds the probes of `--strict-contract`.
 */

import { readFileSync } from 'node:fs';
import type { CheckFn, CheckResult } from './exec.js';
import type { ContractItem, ContractOutcome, ContractRule, CoreContract } from './contract.js';
import { parseCookieFile } from './shell.js';

export interface HttpCheckOptions {
  baseUrl: string;
  /** Optional bearer token to exercise the authenticated MCP path. */
  mcpToken?: string;
  /** Per-request timeout. Default 10s. */
  timeoutMs?: number;
}

/**
 * An event stream may never end, so its body is cancelled unread and only status
 * and headers count. `readEventStream` is for MCP calls, whose stream ends with the answer.
 */
async function fetchJson(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  { readEventStream = false } = {},
): Promise<{ status: number; headers: Headers; body: unknown }> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!readEventStream && response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
    await response.body?.cancel();
    return { status: response.status, headers: response.headers, body: undefined };
  }
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    /* keep raw text */
  }
  return { status: response.status, headers: response.headers, body };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rpcResult(body: unknown): Record<string, unknown> | undefined {
  return isRecord(body) && !('error' in body) && isRecord(body.result) ? body.result : undefined;
}

interface Failure {
  check: string;
  message: string;
}

/** Runs the contract checks and returns a single `af-verify` check result. */
export function httpCheck(options: HttpCheckOptions): CheckFn {
  return async () => {
    const started = Date.now();
    const base = options.baseUrl.replace(/\/+$/, '');
    const timeoutMs = options.timeoutMs ?? 10_000;
    const failures: Failure[] = [];
    const notes: string[] = [];

    const expect = (check: string, condition: boolean, message: string): void => {
      if (condition) notes.push(`ok   ${check}`);
      else failures.push({ check, message });
    };

    try {
      const health = await fetchJson(`${base}/api/health`, { method: 'GET' }, timeoutMs);
      expect('health.status', health.status === 200, `expected 200, got ${health.status}`);
      expect(
        'health.body',
        typeof health.body === 'object' && health.body !== null && (health.body as { status?: string }).status === 'ok',
        'expected { status: "ok" }',
      );

      const ready = await fetchJson(`${base}/api/ready`, { method: 'GET' }, timeoutMs);
      expect('ready.status', ready.status === 200, `expected 200, got ${ready.status}`);
      expect(
        'ready.body',
        typeof ready.body === 'object' && ready.body !== null && (ready.body as { status?: string }).status === 'ready',
        'expected { status: "ready" }',
      );

      const mcpGet = await fetchJson(`${base}/api/mcp`, { method: 'GET' }, timeoutMs);
      expect('mcp.get', mcpGet.status === 405, `expected 405, got ${mcpGet.status}`);
      expect('mcp.allow', (mcpGet.headers.get('allow') ?? '').toUpperCase() === 'POST', 'expected Allow: POST');

      const initializeBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'af-verify', version: '1.0.0' },
        },
      });
      const mcpUnauth = await fetchJson(
        `${base}/api/mcp`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: initializeBody },
        timeoutMs,
      );
      expect('mcp.401', mcpUnauth.status === 401, `expected 401 without token, got ${mcpUnauth.status}`);
      expect(
        'mcp.www-authenticate',
        (mcpUnauth.headers.get('www-authenticate') ?? '').toLowerCase().includes('bearer'),
        'expected WWW-Authenticate: Bearer',
      );

      if (options.mcpToken) {
        const auth = { authorization: `Bearer ${options.mcpToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
        const init = await fetchJson(`${base}/api/mcp`, { method: 'POST', headers: auth, body: initializeBody }, timeoutMs, { readEventStream: true });
        expect('mcp.auth.initialize', init.status === 200, `expected 200, got ${init.status}`);
        const initialized = rpcResult(init.body);
        expect('mcp.auth.initialize.result', initialized !== undefined, 'expected JSON-RPC result without error');
        const list = await fetchJson(
          `${base}/api/mcp`,
          { method: 'POST', headers: auth, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) },
          timeoutMs,
          { readEventStream: true },
        );
        expect('mcp.auth.tools', list.status === 200, `expected 200, got ${list.status}`);
        const tools = rpcResult(list.body);
        expect('mcp.auth.tools.result', tools !== undefined && Array.isArray(tools.tools), 'expected JSON-RPC result with tools array and no error');

        const capabilities = initialized?.capabilities;
        const extensions = isRecord(capabilities) ? capabilities.extensions : undefined;
        if (isRecord(extensions) && 'io.modelcontextprotocol/skills' in extensions) {
          const index = await fetchJson(
            `${base}/api/mcp`,
            { method: 'POST', headers: auth, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'skill://index.json' } }) },
            timeoutMs,
            { readEventStream: true },
          );
          expect('mcp.auth.skills', index.status === 200, `expected 200, got ${index.status}`);
          const contents = rpcResult(index.body)?.contents;
          expect(
            'mcp.auth.skills.result',
            Array.isArray(contents) && contents.some((content: unknown) => isRecord(content) && content.uri === 'skill://index.json' && typeof content.text === 'string'),
            'expected JSON-RPC result with readable skill://index.json contents and no error',
          );
        }
      }
    } catch (error) {
      failures.push({ check: 'http', message: error instanceof Error ? error.message : String(error) });
    }

    const ok = failures.length === 0;
    return {
      name: 'http',
      ok,
      detail: ok ? undefined : `${failures.length} failure(s)`,
      output: [...notes, ...failures.map((failure) => `FAIL ${failure.check}: ${failure.message}`)].join('\n'),
      durationMs: Date.now() - started,
    } satisfies CheckResult;
  };
}

export interface ApiRequestRecord {
  method: string;
  path: string;
}

export interface ApiCoverageOptions {
  baseUrl: string;
  apiKey?: string;
  requests: readonly ApiRequestRecord[];
  timeoutMs?: number;
}

const PUBLIC_OR_PASSWORD_PATHS = new Set([
  '/api/health',
  '/api/ready',
  '/api/capabilities',
  '/api/openapi.json',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/capabilities',
  '/api/auth/local-users/password',
]);

function isAllowedWithoutApiKey(pathname: string): boolean {
  return PUBLIC_OR_PASSWORD_PATHS.has(pathname) || pathname.startsWith('/api/auth/oidc/');
}

function matchOpenApiPath(
  paths: Record<string, unknown>,
  pathname: string,
): Record<string, unknown> | undefined {
  if (Object.hasOwn(paths, pathname) && isRecord(paths[pathname])) {
    return paths[pathname];
  }
  const actual = pathname.split('/').filter(Boolean);
  for (const [pattern, spec] of Object.entries(paths)) {
    if (!isRecord(spec)) continue;
    const expected = pattern.split('/').filter(Boolean);
    if (expected.length === actual.length) {
      if (expected.every((seg, i) => (seg.startsWith('{') && seg.endsWith('}')) || seg === actual[i])) {
        return spec;
      }
    }
  }
  return undefined;
}

/**
 * Checks that every observed `/api/` request stands in `/api/openapi.json`
 * and accepts an API key (except sign-in/out and own-password endpoints).
 */
export async function checkApiRequestsCoverage(options: ApiCoverageOptions): Promise<ContractItem[]> {
  const base = options.baseUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 10_000;
  const items: ContractItem[] = [];

  let paths: Record<string, unknown> | undefined;
  try {
    const spec = await fetchJson(`${base}/api/openapi.json`, { method: 'GET' }, timeoutMs);
    if (spec.status === 200 && isRecord(spec.body) && isRecord(spec.body.paths)) {
      paths = spec.body.paths;
    }
  } catch {
    paths = undefined;
  }
  if (!paths) {
    return [{
      rule: 'api-coverage',
      subject: 'openapi',
      message: 'GET /api/openapi.json: missing or invalid OpenAPI document',
    }];
  }

  const seen = new Set<string>();
  for (const req of options.requests) {
    const method = req.method.toUpperCase();
    const pathname = req.path.split('?')[0]!;
    if (!pathname.startsWith('/api/')) continue;
    const key = `${method} ${pathname}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const spec = matchOpenApiPath(paths, pathname);
    const inSpec = spec !== undefined && Object.hasOwn(spec, method.toLowerCase());
    if (!inSpec) {
      items.push({
        rule: 'api-coverage',
        subject: key,
        message: `${key}: missing in /api/openapi.json`,
      });
    }

    let sessionOnly = false;
    if (options.apiKey && !isAllowedWithoutApiKey(pathname)) {
      try {
        const headers: Record<string, string> = { authorization: `Bearer ${options.apiKey}` };
        const hasBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
        if (hasBody) headers['content-type'] = 'application/json';
        const res = await fetchJson(
          `${base}${pathname}`,
          { method, headers, ...(hasBody ? { body: '{}' } : {}), redirect: 'manual' },
          timeoutMs,
        );
        if (res.status === 401) {
          sessionOnly = true;
          items.push({
            rule: 'api-coverage',
            subject: key,
            message: `${key}: rejected API key (401); accepts only a browser session`,
          });
        }
      } catch (error) {
        items.push({
          rule: 'api-coverage',
          subject: key,
          message: `${key}: failed API key probe (${error instanceof Error ? error.message : String(error)})`,
        });
        continue;
      }
    }

    if (inSpec && !sessionOnly) {
      items.push({ rule: 'api-coverage', subject: key });
    }
  }
  return items;
}

export interface ContractProbeOptions {
  baseUrl: string;
  /** Cookie file of a signed-in user. */
  cookieFile?: string;
  mcpToken?: string;
  /** Observed `/api/` requests (e.g. from a browser walk) to verify against OpenAPI and API-key auth. */
  apiRequests?: readonly ApiRequestRecord[];
  /** Relayed tools of other services; matching tools are not linted. */
  federatedTools?: readonly FederatedToolPrefix[];
  /** Per-request timeout. Default 10s. */
  timeoutMs?: number;
}

/** A tool prefix that belongs to another service, relayed by this one. */
export interface FederatedToolPrefix {
  prefix: string;
  reason: string;
}

/** Larger than any body limit core sets by default (MCP: 4 MiB). */
const TOO_LARGE_BYTES = 5 * 1024 * 1024;
const UNKNOWN_ID = 'af-verify-no-such-id';
const UNKNOWN_PATH = '/api/af-verify-no-such-address';
const INVALID = ['invalid_request', 'invalid_json', 'validation_error', 'missing_username'];
const TOO_LARGE = ['body_too_large', 'payload_too_large'];

interface Answer {
  status: number;
  body: unknown;
}

/** The body as JSON, also when it comes as one server-sent event. */
function eventBody(body: unknown): unknown {
  if (typeof body !== 'string') return body;
  const data = body.split(/\r?\n/).filter((line) => line.startsWith('data:')).at(-1)?.slice('data:'.length);
  if (data === undefined) return body;
  try {
    return JSON.parse(data);
  } catch {
    return body;
  }
}

/** Only cookies meant for this host are sent. */
function cookieHeader(file: string, baseUrl: string): string {
  const host = new URL(baseUrl).hostname;
  return parseCookieFile(file, baseUrl)
    .filter((cookie) => {
      const domain = cookie.domain?.replace(/^\./, '');
      return !domain || host === domain || host.endsWith(`.${domain}`);
    })
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

/** Status and error code only: a body may hold what a log must not. */
function describe(answer: Answer): string {
  const code = isRecord(answer.body) && typeof answer.body.error === 'string' ? ` ${answer.body.error}` : '';
  return `${answer.status}${code}`;
}

/** What is wrong with an answer, or `undefined`. */
function judge(
  answer: Answer,
  expected: { statuses: readonly number[]; codes?: readonly string[]; fields?: readonly string[] },
  contract: CoreContract,
): string | undefined {
  if (!expected.statuses.includes(answer.status)) {
    return `answered ${describe(answer)}, expected ${expected.statuses.join(' or ')}`;
  }
  const body = isRecord(answer.body) ? answer.body : undefined;
  if (answer.status >= 400) {
    const code = body?.error;
    if (typeof code !== 'string') return `answered ${answer.status} without { error: <code> }`;
    if (expected.codes ? !expected.codes.includes(code) : !Object.hasOwn(contract.errorCodes, code)) {
      return `answered ${answer.status} with the code "${code}", expected ${expected.codes?.join(' or ') ?? 'one of errorCodes'}`;
    }
  } else if (answer.status < 300 && expected.fields?.length) {
    const missing = expected.fields.filter((field) => !body || !Object.hasOwn(body, field));
    if (missing.length > 0) return `the ${answer.status} answer lacks ${missing.join(', ')}`;
  }
  return undefined;
}

/**
 * Rules 4 and 5 of `--strict-contract`, against a running service.
 *
 * Nothing it sends changes data: with a session, only reads, unknown ids and
 * bodies that must be refused are sent, and nobody is signed out.
 */
export async function contractProbes(
  contract: CoreContract,
  options: ContractProbeOptions,
): Promise<ContractOutcome & { service?: string }> {
  const base = options.baseUrl.replace(/\/+$/, '');
  const origin = new URL(base).origin;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const items: ContractItem[] = [];
  const notes: string[] = [];
  const add = (rule: ContractRule, subject: string, label: string, message: string | undefined): void => {
    items.push({ rule, subject, ...(message ? { message: `${label}: ${message}` } : {}) });
  };

  const cookie = options.cookieFile ? cookieHeader(options.cookieFile, base) : '';
  if (!options.cookieFile) notes.push('the addresses with a session (give --cookie-file <file>)');

  const send = async (
    method: string,
    path: string,
    init: { body?: string; session?: boolean; headers?: Record<string, string> } = {},
  ): Promise<Answer | string> => {
    const headers: Record<string, string> = { ...init.headers };
    if (init.body !== undefined) headers['content-type'] ??= 'application/json';
    if (init.session) {
      headers.cookie = cookie;
      // As a browser would, for the cross-site check. Without a cookie no Origin is sent, as by MCP and API clients.
      if (method !== 'GET') headers.origin = origin;
    }
    try {
      const answer = await fetchJson(`${base}${path}`, { method, headers, body: init.body, redirect: 'manual' }, timeoutMs, {
        readEventStream: method === 'POST' && path === contract.httpContract.mcp?.path,
      });
      return { status: answer.status, body: eventBody(answer.body) };
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : '';
      return `no answer: ${error instanceof Error ? error.message : String(error)}${cause}`;
    }
  };
  const probe = async (
    rule: ContractRule,
    subject: string,
    label: string,
    answer: Answer | string,
    expected: Parameters<typeof judge>[1],
  ): Promise<void> => {
    if (typeof answer !== 'string' && answer.status === 429 && !expected.statuses.includes(429)) {
      notes.push(`${label} (429, rate limited)`);
      return;
    }
    add(rule, subject, label, typeof answer === 'string' ? answer : judge(answer, expected, contract));
  };

  const health = await send('GET', contract.httpContract.health!.path);
  if (typeof health === 'string') {
    add('http-addresses', 'health', `GET ${contract.httpContract.health!.path}`, health);
    notes.push('the other addresses (the service does not answer)');
    return { items, notes };
  }
  const service = isRecord(health.body) && typeof health.body.service === 'string' ? health.body.service : undefined;

  const capabilities = await send('GET', contract.httpContract.authCapabilities!.path);
  const offered = typeof capabilities !== 'string' && isRecord(capabilities.body) ? capabilities.body : {};
  const keys = await send('GET', contract.httpContract.keys!.path);
  const features = {
    localLogin: offered['local'] !== false,
    oidc: offered.oidc === true,
    localKeys: typeof keys === 'string' || keys.status !== 404,
  };
  if (!features.localLogin) notes.push('the local sign-in addresses (the service reports local: false)');
  if (!features.oidc) notes.push('the OIDC addresses (the service reports oidc: false)');
  if (!features.localKeys) notes.push('/api/keys (the service answers 404: no local keys)');

  if (cookie) {
    const session = await send('GET', contract.httpContract.session!.path, { session: true });
    const signedIn = typeof session !== 'string' && isRecord(session.body) && session.body.authenticated === true;
    add('http-addresses', 'session', 'GET /api/auth/session with a session',
      signedIn ? undefined : 'the cookie file is not accepted as a session (authenticated is not true)');
  } else if (options.cookieFile) {
    add('http-addresses', 'session', 'with a session', 'the cookie file holds no cookie for this host');
  }

  const routes = Object.entries(contract.httpContract).filter(([, route]) => !route.when || features[route.when]);
  for (const [name, route] of routes) {
    const path = route.path.replace('{id}', UNKNOWN_ID);
    const byId = path !== route.path;
    for (const [method, expected] of Object.entries(route.methods)) {
      const label = `${method} ${route.path}`;
      const body = method === 'GET' || method === 'DELETE' ? undefined : '{}';
      if (expected.right === 'public') {
        const answer = await send(method, path, { body });
        // 405 is never right for a method the contract names.
        const statuses = method === 'GET'
          ? expected.statuses.filter((status) =>
              status < 400 || status === 503 || (name.startsWith('oidc') && status < 500 && status !== 405))
          : name === 'login'
            // An empty body is refused; the login never succeeds here.
            ? [400, 401]
            : expected.statuses.filter((status) => status < 400);
        // Readiness answers 503 with the state of its checks, not with an error.
        if (name === 'ready' && typeof answer !== 'string' && answer.status === 503) {
          add('http-addresses', name, label, undefined);
        } else {
          await probe('http-addresses', name, label, answer, { statuses, fields: expected.fields });
        }
        continue;
      }
      await probe('http-addresses', name, `${label} without a session`, await send(method, path, { body }),
        { statuses: [401], codes: ['unauthorized'] });
      if (!cookie || expected.right === 'token') continue;
      // Without an id a signed-in change would reach the caller's own data.
      if (!byId && (method === 'PATCH' || method === 'DELETE')) continue;
      const answer = await send(method, path, { body, session: true });
      // A read succeeds; a change gets an empty body or an unknown id and is refused.
      const statuses = expected.statuses.filter((status) =>
        method === 'GET'
          ? status < 300 || status === 403
          : status >= 400 && status < 500 && status !== 401 && status !== 405 && (byId || status !== 404));
      // 403: a signed-in caller without the right. 501: a user store that cannot do it.
      await probe('http-addresses', name, `${label} with a session`, answer, {
        statuses: expected.statuses.includes(501) ? [...statuses, 501] : statuses,
        fields: expected.fields,
      });
    }

    const wrongMethod = ['PUT', 'POST', 'PATCH', 'DELETE', 'GET'].find((m) => !Object.hasOwn(route.methods, m)) ?? 'PUT';
    const wrong = await send(wrongMethod, path, { session: Boolean(cookie) });
    let message: string | undefined;
    if (typeof wrong === 'string') message = wrong;
    else if (wrong.status !== 405) message = `answered ${describe(wrong)}, expected 405`;
    // Next answers 405 without a body; a body has to carry the code.
    else if (wrong.body !== undefined && !(isRecord(wrong.body) && wrong.body.error === 'method_not_allowed')) {
      message = 'answered 405 with a body without the code method_not_allowed';
    }
    add('http-wrong-method', name, `${wrongMethod} ${route.path}`, message);
  }

  await probe('http-unknown-address', 'get', `GET ${UNKNOWN_PATH}`, await send('GET', UNKNOWN_PATH),
    { statuses: [404], codes: ['not_found'] });
  await probe('http-unknown-address', 'post', `POST ${UNKNOWN_PATH}`, await send('POST', UNKNOWN_PATH, { body: '{}' }),
    { statuses: [404], codes: ['not_found'] });

  const bearer: Record<string, string> = options.mcpToken
    ? { authorization: `Bearer ${options.mcpToken}`, accept: 'application/json, text/event-stream' }
    : {};
  const targets = [
    { name: 'login', when: features.localLogin, session: false, wrong: { username: 1, password: ['x'] } },
    { name: 'keys', when: features.localKeys && Boolean(cookie), session: true, wrong: { name: 1, scopes: 'x' } },
    { name: 'localUsers', when: features.localLogin && Boolean(cookie), session: true, wrong: { username: 1, password: ['x'] } },
    { name: 'mcp', when: Boolean(options.mcpToken), session: false, wrong: { jsonrpc: 1, method: ['x'] } },
  ];
  if (!options.mcpToken) notes.push('the MCP body, tools and refusal (set AF_VERIFY_MCP_TOKEN)');
  for (const target of targets) {
    const route = contract.httpContract[target.name];
    if (!route || !target.when) continue;
    const headers = target.name === 'mcp' ? bearer : {};
    const bodies = [
      { kind: 'malformed', body: '{"af-verify":', statuses: [400], codes: INVALID },
      { kind: 'wrongly typed', body: JSON.stringify(target.wrong), statuses: [400], codes: INVALID },
      { kind: 'too large', body: JSON.stringify({ padding: 'x'.repeat(TOO_LARGE_BYTES) }), statuses: [413], codes: TOO_LARGE },
    ];
    for (const { kind, body, statuses, codes } of bodies) {
      const answer = await send('POST', route.path, { body, session: target.session, headers });
      const label = `POST ${route.path} with a ${kind} body`;
      // MCP may refuse in the form of its protocol.
      if (target.name === 'mcp' && typeof answer !== 'string' && statuses.includes(answer.status) &&
        isRecord(answer.body) && isRecord(answer.body.error)) {
        add('http-bad-body', target.name, label, undefined);
        continue;
      }
      await probe('http-bad-body', target.name, label, answer, { statuses, codes });
    }
  }

  if (options.mcpToken) await mcpProbes();
  if (options.apiRequests?.length) {
    items.push(...(await checkApiRequestsCoverage({
      baseUrl: base,
      apiKey: options.mcpToken,
      requests: options.apiRequests,
      timeoutMs,
    })));
  }
  return { items, notes, service };

  async function mcpProbes(): Promise<void> {
    const path = contract.httpContract.mcp!.path;
    const rpc = async (method: string, params: unknown): Promise<Record<string, unknown> | string> => {
      const answer = await send('POST', path, {
        headers: bearer,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      if (typeof answer === 'string') return answer;
      const result = answer.status === 200 ? rpcResult(answer.body) : undefined;
      return result ?? `answered ${describe(answer)} without a result`;
    };

    const tools: Array<Record<string, unknown>> = [];
    let cursor: unknown;
    // The page count is bounded so that a repeating cursor cannot hold the check.
    for (let page = 0; page < 100; page += 1) {
      const listed = await rpc('tools/list', typeof cursor === 'string' ? { cursor } : {});
      if (typeof listed === 'string' || !Array.isArray(listed.tools)) {
        add('mcp-tools', 'tools/list', 'tools/list', typeof listed === 'string' ? listed : 'the result has no tools');
        return;
      }
      tools.push(...listed.tools.filter(isRecord));
      cursor = listed.nextCursor;
      if (typeof cursor !== 'string') break;
    }

    const federatedTools = options.federatedTools ?? [];
    const isFederated = (tool: Record<string, unknown>): boolean =>
      federatedTools.some((entry) => String(tool.name).startsWith(entry.prefix));
    const ownTools = tools.filter((tool) => !isFederated(tool));
    const relayedTools = tools.filter(isFederated);

    const findings = contract.lintTools(ownTools, service ?? 'unknown');
    for (const tool of ownTools) {
      const name = String(tool.name);
      const own = findings.filter((finding) => finding.tool === name);
      if (own.length === 0) add('mcp-tools', name, name, undefined);
      for (const finding of own) add('mcp-tools', name, name, `${finding.rule}: ${finding.message}`);
    }
    if (relayedTools.length > 0) {
      notes.push(`${relayedTools.length} federated MCP tool(s) not linted: ${relayedTools.map((tool) => String(tool.name)).join(', ')}`);
    }

    // A read-only tool with a field it does not know: refused, and harmless if it is not.
    const readOnly = ownTools.find((tool) => isRecord(tool.annotations) && tool.annotations.readOnlyHint === true);
    if (!readOnly) {
      notes.push(`the refused MCP call (${relayedTools.length > 0 ? 'no own tool' : 'no tool'} is marked read-only)`);
      return;
    }
    const name = String(readOnly.name);
    const result = await rpc('tools/call', { name, arguments: { af_verify_unknown_field: true } });
    let message: string | undefined;
    if (typeof result === 'string') message = result;
    else if (result.isError !== true) message = 'an unknown field was not refused';
    else {
      const first = Array.isArray(result.content) ? (result.content[0] as unknown) : undefined;
      let refusal: unknown;
      try {
        refusal = JSON.parse(String(isRecord(first) ? first.text : ''));
      } catch {
        refusal = undefined;
      }
      if (!isRecord(refusal) || typeof refusal.error !== 'string' || typeof refusal.message !== 'string') {
        message = "the refusal is not { error, message } (createMcpHandler: errorForm 'contract')";
      } else if (!Object.hasOwn(contract.errorCodes, refusal.error)) {
        message = `the refusal carries the code "${refusal.error}", which is not in errorCodes`;
      }
    }
    add('mcp-refusal', name, `refused call of ${name}`, message);
  }
}
