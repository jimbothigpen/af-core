# core-352 evidence

Base: `3fa966d584c5e5390f3ce85b04b4b0437b54dce5`.

## Red

Installed dependencies with `env -i HOME="$HOME" PATH="$PATH" npm ci` in `code` before tests (596 packages; one low-severity audit finding).

`env -i HOME="$HOME" PATH="$PATH" npm test --workspace=@agent-fabric/core -- test/mcp/client-protocol.test.ts`: 33 tests, 9 failed, 24 passed. All nine regression cases fail on the base: session recovery, protocol rollback, empty SSE, missing tool schema, unknown content, structured lists, extra content fields, absent content-type, and HTTP 400 error shape.

The tenth added case, sessionless 404, already passes on the base: exactly one tools/call request. This is a negative control, not a pre-existing regression; asserting failure would contradict the required behavior. PM notified.
