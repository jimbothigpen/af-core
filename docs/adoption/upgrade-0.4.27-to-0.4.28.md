# Upgrading from 0.4.27 to 0.4.28

## Breaking: `scrubPii` passes text through when `pii_guard` has no model

The `pii_guard` role is optional. Before, an enabled slot with no targets (the state of a role with no model) threw `PiiUnavailableError`, or returned `degraded: true` with `failOpen: true`. Now it returns the text unchanged with `redacted: false` and `degraded: false`.

These still throw `PiiUnavailableError` unless the slot has `failOpen: true`:

- configured targets that all fail or have no usable endpoint;
- a saved role setting that cannot be read (`slot.error`). Before, such a setting let the text through unchecked.

If your service relied on the error to stop unchecked text while no model is chosen, check before the call that `roles.getSlot('pii_guard').targets` is not empty, and refuse the text yourself.

## Breaking: reranking uses rerank models only

`createReranker` takes one `/rerank` model (`RerankEndpoint`, for example `RerankerClient` from `@agent-fabric/models`). It no longer ranks with a chat model.

| Before | Now |
| --- | --- |
| `createReranker(chatModel)` ranked with a chat prompt | a type error; without types, the input order with `failOpen: true`, `reason: 'unsupported_model'` |
| `reranker.model` was that chat model | removed |
| `options.model` accepted a chat model | takes a `/rerank` model only |
| `reason: 'truncated'` for a cut-off chat reply | no longer given |

## Steps

1. Run the type check: it names the calls that pass a chat model.
2. Pass `new RerankerClient({ baseUrl, apiKey, model })` for the target of the `reranker` role instead.
3. In the model settings, choose a rerank model for the `reranker` role.
