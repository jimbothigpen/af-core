# <service> Architecture

## Parts

<The main modules under `src/` and what each does.>

## Data

<Tables, and what is kept under `DATA_DIR`.>

## Interfaces

- HTTP: the common addresses are core's (`/api/health`, `/api/ready`, `/api/keys`, `/api/audit`). Own ones are `/api/<things>/{id}`, plural nouns.
- MCP: `POST /api/mcp`. <Tools and events.>

## Names

- Rights: `<service>:<thing>:<verb>`, verbs `read`, `write`, `delete`, `run`, `approve`; `<service>:admin`.
- Audit actions: `<thing>.<verb>`. Reads of health, readiness and pages, and heartbeats, are not audited.
- Redis: `af:<service>:<purpose>:…` through core's prefix.
- Docker secrets: `af_<service>_<setting in lower case>_v<n>`.

## Logs

Core's logger, one JSON line per event with service, version and request id. No `console` in server code.

## Deployment

- Image: `Dockerfile`, user `node`, port 3000, health check on `/api/health`, labels `org.opencontainers.image.version`, `revision`, `source`.
- The new container starts first, then the old one stops. A failed start goes back automatically.
- Memory limit: <limit>.
- The running service has the same three labels.

`compose.yaml` is for running the service on one machine; it is not the deployment.
