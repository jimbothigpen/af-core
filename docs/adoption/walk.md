# The walk (`af-verify --only walk`)

One script does in a real browser what a finished service must be able to do. What cannot be done counts as missing: every step names what it lacks and the walk goes on with the next.

## Run it

The walk needs `playwright-core` and its Chromium, which `@agent-fabric/verify` does not install:

```bash
npm install --no-save playwright-core
npx playwright-core install chromium
```

Against the built service in a directory, with an empty database and a restart:

```bash
npm run build
af-verify --only walk --local .
```

`--local` starts `next start` (or the [own start program](#a-service-with-its-own-start-program)) with its own `DATA_DIR`, `AF_TEST_ALLOW_LOCAL_STATE=true` (so that SQLite and local blobs work there, see [upgrade](upgrade-no-persistent-disk.md)), a first admin from `LOCAL_ADMIN_*`, and `OUTBOUND_ALLOWED_HOSTS` set to the fake server. Of your environment only `PATH`, `HOME`, `DB_BACKEND` and `DATABASE_URL` reach the service. With `DATABASE_URL`, give it an empty database made for this run: the walk writes to it and leaves it that way.

### A service with its own start program

A service that runs one process of its own for API and pages names it in `af-verify.json`:

```json
{ "walk": { "start": ["node", "src/server.ts"] } }
```

The list has two entries: `node` and a file inside the repository. Anything else is an error. Both forms of the walk (browser and `--api`) and every restart run this program, in the service's directory, with the environment described above and `PORT` and `HOSTNAME=127.0.0.1`; it has to listen there. The build (`npm run build`) is still needed. A service that does not get ready is reported with the last 10 lines of its output.

Against a running service, with the cookie of a signed-in admin:

```bash
af-verify --only walk --url https://service.example.test --cookie-file cookies.txt .
```

This runs only the steps that leave nothing behind (9 to 11). `--write` runs all of them.

No step reaches a real model: the walk starts a fake model and MCP server on this machine. A running service has to reach it: give `--fake-host <name of this machine>` and allow that name in the service's `OUTBOUND_ALLOWED_HOSTS`.

### What `--write` leaves on a running service

The walk removes its provider, MCP server and API key and puts the changed setting back. It also writes the previous model choices back; a role that had none before stays saved without a model, and roles set by the environment are not touched. Its two accounts (`walk-admin-…`, `walk-user-…`) are disabled, because accounts cannot be deleted. Their preferences, sessions, assistant proposals and audit rows stay. While the walk runs, the service uses the fake models. Anything that could not be put back is named in the result.

The service is not restarted, so step 5 reports "not checked".

## Steps

| Step | What the walk does | Where |
|---|---|---|
| 1 | Creates an admin account for itself, signs in, signs out, signs in. | `/login`, Settings > Sign-in |
| 2 | Changes its own password; the old one is refused. | Settings > Sign-in |
| 3 | Makes an API key with `<service>:mcp:run`, `<service>:preferences:read` and every other `<service>:…:read` scope the key form offers (no write, delete, approve or admin scope; it fails before making the key when an MCP tool names a read scope the form lacks), lists and calls a read-only MCP tool and reads `/api/user/preferences` with it, revokes it; both answer 401. | Settings > API keys |
| 4 | Adds the fake provider, chooses a model for `agent`, `utility`, `embedding`, `reranker`, `decision`, `stt`, `tts`, `ocr`, `pii_guard`, saves, tests each. | Settings > Providers, Models |
| 5 | Changes a setting of the service, restarts, reads it again. | Settings > General |
| 6 | Adds an MCP server and tests it. | Settings > MCP servers |
| 7 | Saves theme, density and language; a second browser shows and uses them. | Settings > Preferences |
| 8 | A user without admin rights sees no admin section and is refused at the admin addresses. | `/settings` |
| 8a | Asks the assistant for a change, applies the proposal and checks the value; rejects a second one. | `/assistant` |
| 9 | The audit log holds an entry for each step that passed. | Settings > Audit log, `/api/audit` |
| 10 | Searches, finds, and keeps the search over a reload. | `/users` |
| 11 | `/api/health`, `/api/ready`, the version, `/api/openapi.json`; `/login` and `/settings` at 1440 and 390 px, light and dark, without a console error. | |

## What a service has to do

The walk finds what `af-template` has, so a service copies these from it:

- A search field with `?q=` on `/users` (`SearchField`, `useSearchParam`).
- An MCP tool marked `readOnlyHint: true`, and the rights `<service>:mcp:run` and `<service>:preferences:read`.
- At least one own setting of type `int`, `number` or `string` for step 5 and 8a.
- Audit rows for sign-in and sign-out (`src/app/api/auth/login/route.ts`, `logout/route.ts`), MCP tool calls (`onAudit` in `src/app/api/mcp/route.ts`, `src/lib/audit.ts`) and user changes (`auditStore` of `createLocalUsersRouter`).
- `preferencesPath={user ? undefined : false}` on `ServiceDocument`, so that the sign-in page asks for no preferences and logs no 401.
