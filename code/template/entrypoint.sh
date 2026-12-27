#!/bin/sh
# Agent Fabric service entrypoint (docs/ARCHITECTURE.md §3).
#
# Hydrates every `*_FILE` secret into its plain env var (Docker/Swarm secrets
# are files), then hands off to the Next.js standalone server.
#
# POSIX sh only (no bashisms): indirection is done with `printenv`, and
# `<NAME>_FILE` takes precedence over an inline `<NAME>` (docs/ARCHITECTURE.md
# §2.2 / `@agent-fabric/core/config` `getEnvOrFile`).
set -eu

for file_var in $(env | awk -F= '/_FILE=/{print $1}'); do
  # Skip certificate/CA path variables: these are file paths read directly by
  # the server/Node, not secrets to hydrate into inline env vars.
  case "$file_var" in
    *_CA_FILE|SSL_CERT_FILE) continue ;;
  esac
  name="${file_var%_FILE}"
  path="$(printenv "$file_var")"
  if [ -z "$path" ]; then
    continue
  fi
  if [ ! -r "$path" ]; then
    echo "entrypoint: secret file for $file_var is not readable" >&2
    exit 1
  fi
  # The file always wins over an inline value.
  value="$(cat "$path")"
  cr="$(printf '\r')"
  lf='
'
  while :; do
    case "$value" in
      *"$cr") value="${value%"$cr"}" ;;
      *"$lf") value="${value%"$lf"}" ;;
      *) break ;;
    esac
  done
  export "$name=$value"
  unset "$file_var"
done

# Locate the Next.js standalone server. In this npm workspace `next build`
# emits `.next/standalone/template/server.js` (the workspace package name is
# the standalone subdirectory); a single-package build emits
# `.next/standalone/server.js`. Both layouts are supported, and `NEXT_SERVER`
# overrides the search entirely.
if [ -n "${NEXT_SERVER:-}" ]; then
  server="$NEXT_SERVER"
elif [ -f /app/server.js ]; then
  server=/app/server.js
elif [ -f /app/template/server.js ]; then
  server=/app/template/server.js
elif [ -f server.js ]; then
  server=server.js
elif [ -f template/server.js ]; then
  server=template/server.js
else
  echo "entrypoint: no server.js found; set NEXT_SERVER to the standalone entrypoint" >&2
  exit 1
fi

exec node "$server"
