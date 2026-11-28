# Changelog

## Unreleased
- Fixed cross-provider handoff validation: successor threads are spawned as ordinary parented continuation threads, not source-derived forks; the illegal `sourceThreadId` argument was removed so BB core no longer rejects fallback handoffs with `sourceThreadId requires an originKind`.
- Hierarchy preserved across cross-provider handoffs: successors keep the origin's `sectionId` and link back via `sourceThreadId`; a successor parents under the nearest live ancestor successor (P' → C') so the visible tree mirrors the original. Restore cascades: the successor's subtree is re-parented to the origin and the leaf successor is archived as history. New commands: `bb fallback live THREAD_ID` (live thread id for automations), `bb fallback tree THREAD_ID`.
- Chain exhausted (or a handoff refused by the hourly limit): instead of leaving the thread in `error` for a human, queue the failed turn to be auto-retried when the limit resets (or after the cooldown). Capped at 5 attempts via core's attempt counter.
- Default chains for providers without builtin defaults (codex, acp-hermes-agent, acp-antigravity): the default chain now falls back straight to the configured fallback model instead of leaving the thread uncovered.

## 0.2.0
- Cross-provider fallback: a chain entry with `providerId` of another provider continues the work in a successor thread (parent = original thread, same environment, compact history + the failed request). When the primary recovers the chat returns to it and receives the successor's result.
- Default chains per provider, applied lazily on the first technical failure of a thread without its own chain (`autoDefaults` setting, `bb fallback defaults`). Per-thread `set` / `off` overrides.
- Quota errors without a structured category (for example opencode "quota exhausted") are treated as switchable; `quota-exhausted` is switchable explicitly.
- Never revives threads: system notices are not replayed, and threads that were already in `error` when armed only replay turns a person sent.
- Loop guard: at most 3 handoffs per thread per hour; a successor's own completion notice does not spawn another successor.
- Per-thread `cooldownMinutes`; `bb fallback simulate` to test a chain without a real outage.

## 0.1.0
- Same-provider fallback chains with automatic return to the primary model.
