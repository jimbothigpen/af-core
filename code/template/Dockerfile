# syntax=docker/dockerfile:1.7
# Reference Agent Fabric service image (docs/ARCHITECTURE.md §3).
# Build from the repository root so the `@agent-fabric/core` workspace is available:
#   docker build -f code/template/Dockerfile --secret id=npmrc,src=/path/to/.npmrc .

FROM node:26.14.0-slim AS base
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    DATA_DIR=/data \
    NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
RUN mkdir -p /data && chown node:node /data

# --- deps ---------------------------------------------------------------
FROM base AS deps
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY code/package.json code/package-lock.json* ./
COPY code/packages/core/package.json packages/core/
COPY code/packages/models/package.json packages/models/
COPY code/packages/verify/package.json packages/verify/
COPY code/template/package.json template/
# Optional npm registry auth for `@agent-fabric/core`; never committed.
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc \
    npm ci --include=dev --workspace af-template --workspace @agent-fabric/core --include-workspace-root

# --- build ---------------------------------------------------------------
FROM deps AS build
COPY code/tsconfig.base.json ./
COPY code/packages/core packages/core
COPY code/template template
RUN npm run build --workspace @agent-fabric/core \
 && npm run build --workspace af-template \
 && node template/scripts/generate-icons.mjs

# --- runtime ---------------------------------------------------------------
FROM base AS runtime
# In this npm workspace the standalone output keeps the workspace package name:
# `/app/template/server.js` (+ `/app/node_modules`). entrypoint.sh probes both
# `/app/server.js` and `/app/template/server.js`, so a single-package build also
# boots unchanged.
COPY --from=build --chown=node:node /app/template/.next/standalone ./
COPY --from=build --chown=node:node /app/template/.next/static ./template/.next/static
COPY --from=build --chown=node:node /app/template/public ./template/public
COPY --chown=node:node code/template/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
USER node
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/entrypoint.sh"]
