---
name: model-fallback
description: Per-chat model fallback chain for BB — keep a chat running on a fallback model while its primary model is unavailable (rate limit, quota, 5xx), and return to the primary when it recovers. Use when setting up or inspecting `bb fallback`.
---

# Model Fallback

Each chat can carry a chain of models: entry 0 is the primary. When a turn fails
with a technical error (rate limit, quota, 5xx, connection drop, provider
refusal), the plugin re-runs the failed request on the next chain entry and
moves the chat's sticky model with it, so the conversation continues on the
fallback without losing context. When the cooldown passes — or earlier, at the
provider's own rate-limit reset — the chat returns to the primary model.

Only technical failures switch models. Content errors (`bad-request`, `policy`,
`context-window-exceeded`, …) are left alone: the failed turn stays exactly as
core applied it.

## Commands

```sh
bb fallback status THREAD_ID [--json]        # chain and current state
bb fallback set THREAD_ID CHAIN_JSON [--json] # set the chain (primary first)
bb fallback on THREAD_ID [--json]            # enable for the chat
bb fallback off THREAD_ID [--json]           # disable for the chat
bb fallback reset THREAD_ID [--json]         # return to the primary now
bb fallback clear THREAD_ID [--json]         # remove the configuration
bb fallback log [THREAD_ID] [--json]         # recent model switches
```

`CHAIN_JSON` example (entries without `providerId` belong to the chat's own provider):

```json
{"enabled": true, "chain": [{"model": "claude-sonnet-5-5"}, {"model": "claude-haiku-5-5"}]}
```

Optional per-entry fields: `reasoningLevel`, `serviceTier`. A level the model
does not support is snapped to the model's own default.

## Settings

`bb plugin config model-fallback set <key> <value>`

- `enabled` (default true) — master switch.
- `switchableCategories` — comma-separated `ProviderErrorInfo` categories that
  trigger a fallback (default: rate-limit, overloaded, budget-exceeded,
  connection-failed, stream-disconnected, internal, unknown).
- `cooldownMinutes` (default 10) — how long the primary counts as unavailable
  when the provider reports no rate-limit reset.

## Cross-provider chains

An entry with `"providerId"` of another provider continues in a successor thread
(BB cannot change a thread's provider): `{"providerId":"claude-code","model":"claude-haiku-5-5"}`.
The first entry must be the chat's own provider. When the primary returns, the
successor's result is sent back to the original thread.

Default chains are built on the first technical failure of a thread without a
chain (`autoDefaults`): see `bb fallback defaults`. `bb fallback off THREAD_ID`
opts a chat out. Test with `bb fallback simulate THREAD_ID --text "..." --cooldown 1`.
Settings also include `autoDefaults` and `maxHandoffsPerHour` (default 3).

## Constraints

- **One provider per thread.** Same-provider entries stay in the chat; other
  providers continue in a successor thread (parent = original). Messages sent to
  the original thread while the primary is down start another successor.
- System notices are never replayed, and threads already in `error` when the
  chain was set are not revived.
- The failed request is re-run with `threads.editMessage` where the provider
  supports it, otherwise re-sent as a new message.
- After `bb plugin config model-fallback set ...`, reload the plugin:
  `bb plugin reload model-fallback`.
