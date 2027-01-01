# Upgrading from 0.4.27 to 0.4.28

## Breaking: `scrubPii` passes text through when `pii_guard` has no model

The `pii_guard` role is optional. Before, an enabled slot with no targets (the state of a role with no model) threw `PiiUnavailableError`, or returned `degraded: true` with `failOpen: true`. Now it returns the text unchanged with `redacted: false` and `degraded: false`.

These still throw `PiiUnavailableError` unless the slot has `failOpen: true`:

- configured targets that all fail or have no usable endpoint;
- a saved role setting that cannot be read (`slot.error`). Before, such a setting let the text through unchecked.

If your service relied on the error to stop unchecked text while no model is chosen, check before the call that `roles.getSlot('pii_guard').targets` is not empty, and refuse the text yourself.

## Breaking: `createReranker` takes one model

The unpublished second argument (a chat model asked when `/rerank` fails) is gone. Pass the form that matches the model of the `reranker` role: a `/rerank` model (for example `RerankerClient`) or a chat model. A failed rerank keeps the input order with `failOpen: true` and a `reason`.
