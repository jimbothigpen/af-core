# Contributing to `af-core`

Thank you for contributing to Agent Fabric (`af-core`).

## Workspace Structure

- `code/packages/core` — `@agent-fabric/core` shared runtime libraries (`db`, `config`, `auth`, `mcp`, `ops`, `ai`, `agent`, `ui`, `tailwind`, `icons`, `net`, `cache`, `storage`, `otel`, `secrets`)
- `code/packages/verify` — `@agent-fabric/verify` (`af-verify` pre-release verification CLI)
- `code/packages/models` — `@agent-fabric/models` model providers, registry, specialists, and PII guard
- `code/template` — `af-template` reference Next.js App Router service
- `docs/` — architecture and migration documentation

## Prerequisites & Setup

Requires Node.js `>=22.18.0` and npm workspaces:

```bash
cd code
npm ci
```

## Verification Commands

Run all checks from `code/` before opening a pull request:

```bash
npm run build
npm run typecheck
npm run lint --workspace=af-template
npm test
node packages/verify/dist/cli.js template --checks ui --skip http
```

Check package contents with:

```bash
npm pack --dry-run --workspace=@agent-fabric/core
npm pack --dry-run --workspace=@agent-fabric/verify
npm pack --dry-run --workspace=@agent-fabric/models
```

## Public-Repository Hygiene Rules

All commits must be deployment-neutral and safe for a public repository:

- **No internal infrastructure:** never commit internal domains, private LAN/CGNAT IP addresses, real usernames, or host-specific filesystem paths (use `/home/user` when an example path is needed).
- **Use reserved example values:** use `example.test`, `localhost`, `127.0.0.1`, or `*@example.com` in tests and docs.
- **No secrets:** never commit API keys, tokens, private keys, or `.env` files with live credentials.
- **Enforce with `af-verify scrub`:**

```bash
cd code
node packages/verify/dist/cli.js --only scrub packages/core
node packages/verify/dist/cli.js --only scrub packages/verify
node packages/verify/dist/cli.js --only scrub packages/models
node packages/verify/dist/cli.js --only scrub --scrub-dir ../docs template
```

## Pull Requests

- Keep changes focused and include unit tests covering new behavior or bug fixes.
- Update `code/CHANGELOG.md` and package `README.md` files when changing public exports or CLI flags.
- Do not modify unrelated files or weaken `af-verify` security or scrub checks.
