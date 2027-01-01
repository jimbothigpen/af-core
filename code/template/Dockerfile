# syntax=docker/dockerfile:1.7
# Agent Fabric service image. Build from the service directory, which holds package-lock.json:
#   docker build --build-arg BUILD_VERSION=1.0.0 --build-arg GIT_COMMIT="$(git rev-parse HEAD)" \
#     --build-arg SOURCE_URL=https://github.com/OWNER/REPO .

FROM node:26.14.0-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS base
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

# --- deps ---------------------------------------------------------------
# better-sqlite3 has no prebuild for node 26 and compiles from source.
FROM base AS deps
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# Optional auth for a self-hosted npm registry; never committed.
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc npm ci --include=dev

# --- build ---------------------------------------------------------------
FROM deps AS build
COPY . .
RUN npm run icons && npm run build

# --- runtime ---------------------------------------------------------------
FROM base AS runtime
ARG BUILD_VERSION=
ARG GIT_COMMIT=
ARG SOURCE_URL=
# SQLite (without DATABASE_URL) and local blobs (without S3) are kept in /app/data.
# Mount a volume there to keep them: -v app-data:/app/data
ENV BUILD_VERSION=$BUILD_VERSION \
    GIT_COMMIT=$GIT_COMMIT \
    DATA_DIR=/app
LABEL org.opencontainers.image.version="$BUILD_VERSION" \
      org.opencontainers.image.revision="$GIT_COMMIT" \
      org.opencontainers.image.source="$SOURCE_URL"
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
COPY --chown=node:node entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh && mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/entrypoint.sh"]
