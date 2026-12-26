# core-352 evidence

Base: `3fa966d584c5e5390f3ce85b04b4b0437b54dce5`.

## Red

Installed dependencies with `env -i HOME="$HOME" PATH="$PATH" npm ci` in `code` before tests (596 packages; one low-severity audit finding).

`env -i HOME="$HOME" PATH="$PATH" npm test --workspace=@agent-fabric/core -- test/mcp/client-protocol.test.ts`: 33 tests, 9 failed, 24 passed. All nine regression cases fail on the base: session recovery, protocol rollback, empty SSE, missing tool schema, unknown content, structured lists, extra content fields, absent content-type, and HTTP 400 error shape.

The tenth added case, sessionless 404, already passes on the base: exactly one tools/call request. This is a negative control, not a pre-existing regression; asserting failure would contradict the required behavior. PM notified.

## Green

Cherry-picked `537afa67e0da511aabce7ff181b160b1685c7914` unchanged as `1f28d08` after red commit `9632afe`. Protocol file: 33/33 passed, including all ten added cases.

All commands below ran on `ai01` on 2026-12-26, under `env -i HOME="$HOME" PATH="$PATH"`, from `code`:

- `npm run build`: passed across workspaces.
- `npm run typecheck`: passed across workspaces.
- `npm test --workspace=@agent-fabric/core`: 2141 passed, 102 skipped; 119 files passed, 4 skipped.
- `node packages/verify/dist/cli.js packages/core`: 5/5 passed (tsc, test, build, scrub, tool-prefix). Existing note: `src/mcp/protocol.ts:20` lacks toolPrefix.
- `npm test`: passed across workspaces, including release tests and template (77 passed).

Database/Redis integration cases skipped without their service URLs. No production services probed. MCP behavior verified using loopback HTTP servers with SDK 1.x and 2.x backends, not external production services. No ssh, agy, claude, opencode, af-keys, af-msgs, OpenBao, or tmux implementation boundary changed; no live probe required for this change.
