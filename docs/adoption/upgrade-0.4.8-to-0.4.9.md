# Upgrade from 0.4.8 to 0.4.9

What a service changes. Full list: `code/CHANGELOG.md`. Bump `@agent-fabric/core`, `@agent-fabric/models` and `@agent-fabric/verify` together.

## Breaking

- **`lintTools` checks `rightsContract` instead of `mcpContract.scopeLevels`** (`core-1001`). Tool `scopes` must now follow `<short>:<thing>:<verb>` with a verb from `rightVerbs` (`read`, `write`, `delete`, `run`, `approve`) or `<short>:admin`; `mcpContract.scopeLevels` is removed. Rule `annotations` now reads the verb from the last segment (`write`, `delete`, `run` and `approve` are not read-only; only `read` is). Update any tool scope names or custom `lintTools` expectations to match `rightsContract`.
- **`McpLiveClient` adds `request()`** (`core-999`). `McpLiveClient` now has `request(method, params?, options?: McpRequestOptions): Promise<unknown>` for methods without a dedicated wrapper (such as `skills/get`). Any service with its own class implementing `McpLiveClient` must add `request`.

## Non-breaking

- **`createMcpClient` options and 404 fallback** (`core-999`, `core-1000`). `createMcpClient` accepts `resolve` (passed to every address check under `egress` rules) and `clientInfo`, and falls back once to `initialize` when a sessionless `server/discover` returns HTTP `404`.
