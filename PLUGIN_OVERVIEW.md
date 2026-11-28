## What you get

When a chat's model runs out of quota, hits a rate limit or returns a server error, the chat keeps going instead of stopping. The failed request is re-run on the next model of a chain you define, and the chat goes back to its primary model once the limit resets or a cooldown passes.

The chain can cross providers. If the next entry belongs to another provider (for example from an opencode model to Claude Haiku), the plugin starts a successor thread there with a compact history and your last request, then hands the result back to the original thread when the primary model returns.

## How it works

- Set a chain per chat with `bb fallback set`, or rely on the built-in default chains for Claude Code and opencode, built on the first technical failure.
- Only technical failures switch models. Content errors such as bad requests or policy refusals are left alone.
- `bb fallback log` lists every switch, handoff, restore and return.
- `bb fallback simulate` pretends a quota failure so you can test a chain without waiting for a real outage.

## Limits

- BB keeps one provider per thread, so a cross-provider fallback is a separate successor thread, not the same thread on another provider.
- Messages you send to the original thread while its primary model is down fail again and start a new successor, at most three per hour.
- Threads that were already in error when the chain was set are not revived by the plugin.
- Cross-provider fallback needs the target provider installed and signed in.
