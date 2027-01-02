# `af-core` Charter & Governance

## 1. Purpose
`af-core` (`@agent-fabric/core`, `@agent-fabric/models`, `af-template`, and `@agent-fabric/verify` / `af-verify`) is the Agent Fabric **Software Normalization Layer** — extracting and unifying the shared Next.js/TypeScript plumbing across all `af-*` web services (`af-rsch`, `af-wiki`, `af-mmry`, `af-fntn`, `af-task`, `af-msgs`, and `af-keys`).

> **Scope Split:** `af-core` normalizes **how the software is built and configured** (public-safe code, env var *names*, `Dockerfile`, Node.js >=22.18.0 (template image `node:26.14.0-slim`), and shared libraries). Deployment configs and orchestrator wiring live outside `af-core`.

---

## 2. Suite-Wide Non-Negotiable Principles
1. **Standalone Production, No Required Volume:** `@agent-fabric/core/db` supports zero-config SQLite and PostgreSQL (`pg` + Drizzle + advisory-locked migrations), including with `NODE_ENV=production`; local blobs are supported too. SQLite is never touched when `DB_BACKEND=postgres` or `DATABASE_URL` is set. PostgreSQL and Redis are optional for a single replica and both required for HA. Local files are ephemeral unless the deployment optionally mounts `${DATA_DIR}/data`; Dockerfiles must not declare `VOLUME`.
2. **Provider-Agnostic AI Client:** `@agent-fabric/core/ai` supports any standard OpenAI-compatible provider/model configured by users/admins (zero lock-in to any single gateway or scheduler), with configurable shared-GPU safety defaults (reranker/embedding batch & timeout caps, `Retry-After` backpressure) and per-service role subsets.
3. **Central + Local Auth & Auditability:** `@agent-fabric/core/auth` supports OIDC, local admin bootstrap, service-local `<svc>_live_*` keys, optional `af-keys` (`af_live_*`) token introspection (defaulting `grantMode` to `'intersect'`; `'additive'` requires opt-in; central kill-switch wins), AES-256-GCM encryption, and unified `audit_logs`.
4. **Standards-Compliant MCP (`SEP-2640` & `SEP-3415`):** `@agent-fabric/core/mcp` enforces Streamable HTTP Bearer auth, Zod `.strict()` schemas, `readOnlyHint`/`destructiveHint` annotations, compact JSON, output budgets, `SEP-2640` (`io.modelcontextprotocol/skills`) progressive-disclosure `skill://` resources, and `SEP-3415` event streams and webhooks.
5. **Public-Repo Scrub Rule (CRITICAL):** NEVER commit internal domain names, private LAN IPs, real OS/service usernames, internal hostnames, or secrets/API keys into `code/` or `docs/`.

---

## 3. Verification & Release Discipline
1. All changes must pass workspace build, typecheck, lint, unit tests, and `af-verify` checks before merge.
2. Public-repo hygiene (`af-verify --only scrub`) must pass across all packages, template, and documentation.
3. Public exports, CLI flags, and behavior changes must be documented in `code/CHANGELOG.md` and package `README.md` files.
