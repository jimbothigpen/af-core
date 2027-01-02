import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { catalogue } from '@agent-fabric/core/contract';
import { checkAlignment } from '../src/alignment.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function service(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'alignment-work-'));
  dirs.push(dir);
  for (const [file, text] of Object.entries({ 'package.json': '{"name":"af-example"}', ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}
const part = (id: string) => catalogue.find((entry) => entry.id === id)!;

it('needs no answer for absent work; adding hand-written work makes the check ask', () => {
  const entries = [part('db-full-text-search')];
  const dir = service();
  expect(checkAlignment(dir, entries).errors).toEqual([]);
  expect(checkAlignment(dir, entries).entries[0]!.state).toBe('not-applicable');
  writeFileSync(join(dir, 'search.ts'), 'db.query("SELECT ts_rank(document, query) FROM documents");');
  const report = checkAlignment(dir, entries);
  expect(report.errors.some((error) => error.includes('db-full-text-search'))).toBe(true);
});

it('reports old noPlace and exception answers as removable when work is absent', () => {
  for (const alignment of [
    { noPlace: { 'db-full-text-search': 'No search.' } },
    { exceptions: [{ id: 'db-full-text-search', reason: 'custom', coreLacks: 'special', approvedBy: 'operator', files: [] }] },
  ]) {
    const report = checkAlignment(service({ 'af-verify.json': JSON.stringify({ alignment }) }), [part('db-full-text-search')]);
    expect(report.errors.join('\n')).toMatch(/remove/i);
  }
});

it('counts contract catalogue use in a test', () => {
  const report = checkAlignment(service({
    'test/standard.test.ts': 'import { catalogue } from "@agent-fabric/core/contract"; const ids = new Set(catalogue.map(item => item.id)); void ids;',
  }), [part('capability-catalogue')]);
  expect(report.entries[0]!.state).toBe('used');
  expect(report.errors).toEqual([]);
});

it('fails closed for source parse errors', () => {
  const report = checkAlignment(service({ 'broken.ts': 'export const value = ;' }), [part('db-full-text-search')]);
  expect(report.errors.join('\n')).toMatch(/broken.ts.*pars|pars.*broken.ts/i);
});

it('always asks for embedded agents, chat, A2A, models and settings including helper roles', () => {
  const ids = ['agent-runner', 'agent-definitions', 'settings-agent', 'data-agent', 'a2a-server', 'ui-assistant', 'ai-roles', 'settings-schema', 'settings-store', 'settings-routes', 'model-catalogue', 'model-provider-routes', 'model-role-routes', 'model-specialists'];
  for (const id of ids) {
    const entry = part(id);
    expect(entry.everyService, id).toBe(true);
    expect(checkAlignment(service(), [entry]).entries[0]!.state, id).toBe('unanswered');
  }
});

it('detects own work or marks not-applicable for db-* group (8 ids)', () => {
  const cases: Array<[string, Record<string, string>]> = [
    ['db-client', { 'src/db.ts': 'import { Pool } from "pg"; export const p = new Pool();' }],
    ['db-migrations', { 'src/migrate.ts': 'await db.query("SELECT pg_advisory_lock(1)");' }],
    ['db-table-shape', { 'src/schema.ts': 'const a = pgTable("x", {}); const b = sqliteTable("x", {});' }],
    ['db-transactions', { 'src/tx.ts': 'import Database from "better-sqlite3"; import { Mutex } from "async-mutex"; void [Database, Mutex];' }],
    ['db-tenancy', { 'src/tenant.ts': 'await db.query("SET LOCAL app.tenant_id = $1", [id]);' }],
    ['db-topology', { 'src/ha.ts': 'await db.query("SELECT pg_is_in_recovery()");' }],
    ['db-errors', { 'src/err.ts': 'if (err.code === "23505") return Response.json({ error: err.message }, { status: 409 });' }],
    ['db-pagination', { 'src/page.ts': 'export function encodeCursor(v: unknown) { return Buffer.from(JSON.stringify(v)).toString("base64"); }' }],
  ];
  for (const [id, files] of cases) {
    const entry = part(id);
    expect(checkAlignment(service(), [entry]).entries[0]!.state, `${id} empty`).toBe('not-applicable');
    const report = checkAlignment(service(files), [entry]);
    expect(report.entries[0]!.state, `${id} own`).toBe('own');
    expect(report.errors.some((error) => error.includes(id)), `${id} error`).toBe(true);
  }
});

it('detects own work or marks not-applicable for redis, locks, net, storage group (8 ids)', () => {
  const cases: Array<[string, Record<string, string>]> = [
    ['redis-client', { 'src/redis.ts': 'import Redis from "ioredis"; export const r = new Redis();' }],
    ['redis-cache', { 'src/cache.ts': 'export async function get(k: string) { return redis.get(k); }' }],
    ['distributed-lock', { 'src/lock.ts': 'import Redlock from "redlock"; void Redlock;' }],
    ['distributed-rate-limit', { 'src/rl.ts': 'export async function hit(k: string) { return redis.incr(k); }' }],
    ['redis-pubsub', { 'src/pub.ts': 'export async function send(m: unknown) { return redis.publish("ch", JSON.stringify(m)); }' }],
    ['safe-fetch', { 'src/net.ts': 'export async function load(u: string) { return fetch(u); }' }],
    ['webhook-delivery', { 'src/wh.ts': 'import { createHmac } from "node:crypto"; export async function send(u: string, b: string) { const s = createHmac("sha256", "k").update(b).digest("hex"); return fetch(u, { headers: { "x-sig": s } }); }' }],
    ['blob-storage', { 'src/blob.ts': 'import { writeFile } from "node:fs/promises"; export async function saveUpload(p: string, b: Buffer) { return writeFile(p, b); }' }],
  ];
  for (const [id, files] of cases) {
    const entry = part(id);
    expect(checkAlignment(service(), [entry]).entries[0]!.state, `${id} empty`).toBe('not-applicable');
    const report = checkAlignment(service(files), [entry]);
    expect(report.entries[0]!.state, `${id} own`).toBe('own');
    expect(report.errors.some((error) => error.includes(id)), `${id} error`).toBe(true);
  }
});


it('detects own work or marks not-applicable for mcp-* group (8 ids)', () => {
  const cases: Array<[string, Record<string, string>]> = [
    ['mcp-server', { 'src/mcp.ts': 'export function checkMcpScope(scopes: string[]) { if (!scopes.includes("read")) return Response.json({ error: "Forbidden" }, { status: 403 }); return Response.json({ ok: true }); }' }],
    ['mcp-output-budget', { 'src/mcp.ts': 'export function fmt(x: unknown) { return JSON.stringify(x).slice(0, 1000); }' }],
    ['mcp-client', { 'src/mcp.ts': 'import { Client } from "@modelcontextprotocol/sdk/client/index.js"; void Client;' }],
    ['mcp-server-registry', { 'src/app/api/mcp-servers/route.ts': 'export async function GET() { return Response.json([]); }' }],
    ['mcp-prm', { 'src/app/.well-known/oauth-protected-resource/route.ts': 'export async function GET() { return Response.json({}); }' }],
    ['mcp-skills', { 'src/skills.ts': 'import matter from "gray-matter"; void matter;' }],
    ['mcp-events-emit', { 'src/outbox.ts': 'export const tbl = "outbox_events";' }],
    ['mcp-events-subscribe', { 'src/sub.ts': 'export function pollEvents() { setInterval(() => {}, 1000); }' }],
  ];
  for (const [id, files] of cases) {
    const entry = part(id);
    expect(checkAlignment(service(), [entry]).entries[0]!.state, `${id} empty`).toBe('not-applicable');
    const report = checkAlignment(service(files), [entry]);
    expect(report.entries[0]!.state, `${id} own`).toBe('own');
    expect(report.errors.some((error) => error.includes(id)), `${id} error`).toBe(true);
  }
});


it('detects own work or marks not-applicable for ai, models, agent-run-files group (8 ids)', () => {
  const cases: Array<[string, Record<string, string>]> = [
    ['ai-client', { 'src/ai.ts': 'import OpenAI from "openai"; export const c = new OpenAI();' }],
    ['ai-fallback', { 'src/ai.ts': 'export async function run(models: string[]) { for (const m of models) { try { return await complete(m); } catch {} } }' }],
    ['embeddings', { 'src/emb.ts': 'export async function embed(u: string) { return fetch(u + "/v1/embeddings"); }' }],
    ['reranking', { 'src/rr.ts': 'export async function rr(u: string) { return fetch(u + "/rerank"); }' }],
    ['text-chunking', { 'src/chunk.ts': 'import { encoding_for_model } from "js-tiktoken"; void encoding_for_model;' }],
    ['model-slot-runner', { 'src/slot.ts': 'export function resolveGatewayEndpoint() { return null; }' }],
    ['pii-guard', { 'src/pii.ts': 'export function redactPii(s: string) { return s.replace(/\\S+@\\S+/, "[EMAIL]"); }' }],
    ['agent-run-files', { 'src/run.ts': 'export const f = "brief.json";' }],
  ];
  for (const [id, files] of cases) {
    const entry = part(id);
    expect(checkAlignment(service(), [entry]).entries[0]!.state, `${id} empty`).toBe('not-applicable');
    const report = checkAlignment(service(files), [entry]);
    expect(report.entries[0]!.state, `${id} own`).toBe('own');
    expect(report.errors.some((error) => error.includes(id)), `${id} error`).toBe(true);
  }
});


it('detects own work or marks not-applicable for ui-* group 1 (8 ids)', () => {
  const cases: Array<[string, Record<string, string>]> = [
    ['ui-shell', { 'src/app/layout.tsx': 'export default function Layout({ children }: { children: any }) { return <html><body>{children}</body></html>; }' }],
    ['ui-theme', { 'src/theme.tsx': 'import { ThemeProvider } from "next-themes"; void ThemeProvider;' }],
    ['ui-auth', { 'src/auth.tsx': 'export function useSession() { return fetch("/api/auth/session"); }' }],
    ['ui-oauth-consent', { 'src/app/oauth/consent/page.tsx': 'export default function Consent() { return <div />; }' }],
    ['ui-primitives', { 'src/ui.tsx': 'export function Button() { return <button />; }' }],
    ['ui-table', { 'src/tbl.tsx': 'export function T() { return <table />; }' }],
    ['ui-form', { 'src/form.tsx': 'export function FormField() { return <div />; }' }],
    ['ui-toast', { 'src/toast.tsx': 'import { toast } from "sonner"; void toast;' }],
  ];
  for (const [id, files] of cases) {
    const entry = part(id);
    expect(checkAlignment(service(), [entry]).entries[0]!.state, `${id} empty`).toBe('not-applicable');
    const report = checkAlignment(service(files), [entry]);
    expect(report.entries[0]!.state, `${id} own`).toBe('own');
    expect(report.errors.some((error) => error.includes(id)), `${id} error`).toBe(true);
  }
});


it('detects own work or marks not-applicable for ui group 2, config, testing (8 ids)', () => {
  const cases: Array<[string, Record<string, string>]> = [
    ['ui-search', { 'src/search.tsx': 'export function SearchBox({ router }: any) { const p = new URLSearchParams(); p.set("q", "x"); return <button onClick={() => router.push(`?${p}`)} />; }' }],
    ['ui-dialog', { 'src/dlg.tsx': 'export function del() { return window.confirm("ok?"); }' }],
    ['ui-activity-list', { 'src/act.tsx': 'export function ActivityFeed() { return <ul />; }' }],
    ['tailwind-preset', { 'tailwind.config.mjs': 'export default { theme: { colors: { brand: "#000" } } };' }],
    ['suite-icons', { 'src/manifest.ts': 'import { writeFile } from "node:fs/promises"; void writeFile("public/manifest.json", "{}");' }],
    ['secret-encryption', { 'src/enc.ts': 'import { createCipheriv } from "node:crypto"; void createCipheriv;' }],
    ['bootstrap-config', { 'src/boot.ts': 'export const file = "bootstrap.json";' }],
    ['test-helpers', { 'test/oidc.test.ts': 'import { createServer } from "node:http"; createServer((req, res) => { if (req.url === "/.well-known/openid-configuration") res.end("{}"); });' }],
  ];
  for (const [id, files] of cases) {
    const entry = part(id);
    expect(checkAlignment(service(), [entry]).entries[0]!.state, `${id} empty`).toBe('not-applicable');
    const report = checkAlignment(service(files), [entry]);
    expect(report.entries[0]!.state, `${id} own`).toBe('own');
    expect(report.errors.some((error) => error.includes(id)), `${id} error`).toBe(true);
  }
});


it('detects own work or marks not-applicable for ops-* group (8 ids)', () => {
  const cases: Array<[string, Record<string, string>]> = [
    ['next-config', { 'next.config.mjs': 'export default { poweredByHeader: false };' }],
    ['body-limit', { 'src/route.ts': 'export async function POST(req: Request) { return Response.json(await req.json()); }' }],
    ['ui-gate', { 'src/gate.ts': 'export const on = process.env.AF_UI_ENABLED === "true";' }],
    ['capabilities-endpoint', { 'src/app/api/capabilities/route.ts': 'export async function GET() { return Response.json({}); }' }],
    ['openapi-spec', { 'public/openapi.json': '{"openapi":"3.1.0","paths":{}}' }],
    ['route-table', { 'src/server.ts': 'export function handle(url: URL) { if (url.pathname === "/x") return 1; return 0; }' }],
    ['idempotency', { 'src/idem.ts': 'export const sql = "SELECT * FROM idempotency_keys";' }],
    ['background-jobs', { 'src/jobs.ts': 'export function start(queue: any) { setInterval(() => queue.processNext(), 1000); }' }],
  ];
  for (const [id, files] of cases) {
    const entry = part(id);
    expect(checkAlignment(service(), [entry]).entries[0]!.state, `${id} empty`).toBe('not-applicable');
    const report = checkAlignment(service(files), [entry]);
    expect(report.entries[0]!.state, `${id} own`).toBe('own');
    expect(report.errors.some((error) => error.includes(id)), `${id} error`).toBe(true);
  }
});


it('detects own work or marks not-applicable for db-text-filter, audit, contract, otel, secrets, preferences (8 ids)', () => {
  const cases: Array<[string, Record<string, string>]> = [
    ['db-text-filter', { 'src/q.ts': 'export const sql = "SELECT * FROM t WHERE lower(name) LIKE $1";' }],
    ['audit-record', { 'src/audit.ts': 'export const sql = "INSERT INTO audit_logs (action) VALUES ($1)";' }],
    ['mcp-contract', { 'src/mcp.ts': 'export function validateMcpTool(name: string) { return name.length > 0; }' }],
    ['capability-catalogue', { 'src/inv.ts': 'export function buildInventory() { return "@agent-fabric/core/db"; }' }],
    ['telemetry-traces', { 'src/otel.ts': 'import { NodeSDK } from "@opentelemetry/sdk-node"; void NodeSDK;' }],
    ['secret-store', { 'src/sec.ts': 'export const sql = "SELECT value FROM secrets WHERE key = $1";' }],
    ['secret-token', { 'src/tok.ts': 'import { createHmac } from "node:crypto"; export function signToken(s: string) { return createHmac("sha256", "k").update(s).digest("hex"); }' }],
    ['user-preferences', { 'src/pref.ts': 'export const sql = "SELECT * FROM user_preferences";' }],
  ];
  for (const [id, files] of cases) {
    const entry = part(id);
    expect(checkAlignment(service(), [entry]).entries[0]!.state, `${id} empty`).toBe('not-applicable');
    const report = checkAlignment(service(files), [entry]);
    expect(report.entries[0]!.state, `${id} own`).toBe('own');
    expect(report.errors.some((error) => error.includes(id)), `${id} error`).toBe(true);
  }
});


it('detects own work or marks not-applicable for auth group (8 ids)', () => {
  const cases: Array<[string, Record<string, string>]> = [
    ['sessions', { 'src/sess.ts': 'import { getIronSession } from "iron-session"; void getIronSession;' }],
    ['local-users', { 'src/login.ts': 'import bcrypt from "bcrypt"; void bcrypt;' }],
    ['oidc-sso', { 'src/oidc.ts': 'import { Issuer } from "openid-client"; void Issuer;' }],
    ['api-keys', { 'src/keys.ts': 'export const sql = "SELECT * FROM api_keys";' }],
    ['af-keys-introspection', { 'src/intro.ts': 'export function introspectCache() { return new Map(); }' }],
    ['rbac-actor', { 'src/rbac.ts': 'export function mapGroupsToRoles(groups: string[], mapping: Record<string, string>) { return groups.map((g) => mapping[g] ?? "viewer"); }' }],
    ['csrf-guard', { 'src/csrf.ts': 'export function check(req: Request) { return req.headers.get("origin"); }' }],
    ['auth-audit-routes', { 'src/app/api/audit/route.ts': 'export async function GET() { return Response.json([]); }' }],
  ];
  for (const [id, files] of cases) {
    const entry = part(id);
    expect(checkAlignment(service(), [entry]).entries[0]!.state, `${id} empty`).toBe('not-applicable');
    const report = checkAlignment(service(files), [entry]);
    expect(report.entries[0]!.state, `${id} own`).toBe('own');
    expect(report.errors.some((error) => error.includes(id)), `${id} error`).toBe(true);
  }
});


it('detects own work or marks not-applicable for in-memory-rate-limiter and covers every catalogue id', () => {
  const entry = part('in-memory-rate-limiter');
  expect(checkAlignment(service(), [entry]).entries[0]!.state).toBe('not-applicable');
  const report = checkAlignment(service({ 'src/rl.ts': 'import { RateLimiterMemory } from "rate-limiter-flexible"; void RateLimiterMemory;' }), [entry]);
  expect(report.entries[0]!.state).toBe('own');
  expect(report.errors.some((error) => error.includes('in-memory-rate-limiter'))).toBe(true);

  const emptyReport = checkAlignment(service(), catalogue);
  for (const item of emptyReport.entries) {
    const cat = part(item.id);
    if (cat.required || cat.everyService) {
      expect(item.state, item.id).toBe('unanswered');
    } else {
      expect(item.state, item.id).toBe('not-applicable');
    }
  }
});
