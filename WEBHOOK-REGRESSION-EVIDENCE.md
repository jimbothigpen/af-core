# Webhook regression evidence

Base: origin/batch-43 at 1e01e058861f3afc073910cf6bdead1fce742929.

## Red

Temporarily reverse only the production changes from 1e01e05 (equivalent to review/345-webhook-fix at 17bb5de9592a58c435d196891b1eaf83476ae99f).

After `env -i HOME="$HOME" PATH="$PATH" npm ci` in `code`, run:

```
env -i HOME="$HOME" PATH="$PATH" npm test --workspace=@agent-fabric/core -- test/mcp/eventWebhooks-revoked.test.ts -t 'renewal by a sign-in|kind terminated'
```

Result: exit 1; both new tests fail, four unrelated tests skipped. Each new test times out after 6000ms waiting for receiver delivery. Keyless renewal retains the revoked key; forbidden check deletes the subscription but its terminated message never reaches the receiver.

The next commit restores the existing production fix; final production files must match batch-43.
