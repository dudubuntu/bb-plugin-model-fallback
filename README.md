# bb-plugin-model-fallback

Keeps a BB chat working when its model hits a quota or rate limit. The failed request is re-run along a fallback chain — including models of **another provider** — and the chat returns to its primary model when the limit resets.

Русская версия — ниже.

## How it works

1. Each chat has a chain; entry 0 is the primary model.
2. A turn fails with a technical error (rate limit, quota, overload, 5xx, connection drop). Content errors (bad request, policy, context window) are never switched.
3. **Same provider:** the request is re-run on the next entry and the chat's sticky model moves with it.
4. **Other provider** (`"providerId"` on the entry): BB cannot change a thread's provider, so the plugin spawns a **successor thread** (parent = original thread, same environment, compact history + the failed request). The successor's answer is sent back to the original thread when the primary returns.
5. After the provider's own rate-limit reset, or `cooldownMinutes`, a 2-minute sweep returns the chat to the primary.

Chats without a chain get a **default chain** on their first technical failure (setting `autoDefaults`, on by default):

| Provider | Default fallbacks after the chat's own model |
| --- | --- |
| `claude-code` | `claude-sonnet-5-5` → `claude-haiku-5-5` → `acp-opencode:deepseek/deepseek-v4-pro` |
| `acp-opencode` | `deepseek/deepseek-v4-pro` → `deepseek/deepseek-flash` → `claude-code:claude-haiku-5-5` |

Change them with `bb fallback defaults set JSON`; turn off per chat with `bb fallback off THREAD_ID`.

## Commands

```sh
bb fallback status THREAD_ID
bb fallback set THREAD_ID '{"chain":[{"model":"mimo/mimo-v2.6-pro"},{"model":"deepseek/deepseek-v4-pro"},{"providerId":"claude-code","model":"claude-haiku-5-5"}],"cooldownMinutes":10}'
bb fallback on|off|reset|clear THREAD_ID
bb fallback log [THREAD_ID]
bb fallback defaults [show | set JSON | reset]
bb fallback simulate THREAD_ID --text "Reply with 1+1" --cooldown 1   # test without a real outage
```

Entry fields: `model`, optional `providerId`, `reasoningLevel`, `serviceTier`. The first entry must be a model of the chat's own provider.

## Settings

`bb plugin config model-fallback set KEY VALUE`, then `bb plugin reload model-fallback`:
`enabled`, `autoDefaults`, `switchableCategories`, `cooldownMinutes` (default 10), `maxHandoffsPerHour` (default 3).

## Limitations

- One provider per BB thread: cross-provider fallback is a successor thread, not the same thread.
- The original thread gets no visible marker of the handoff; use the parent/child link and `bb fallback log`.
- While the primary is down, a message you send to the original thread fails again and starts another successor (capped by `maxHandoffsPerHour`).
- BB system notices are not replayed, and threads already in `error` when a chain is set are never revived by the plugin.
- The target provider must be installed and signed in.
- Quota errors from some providers arrive without a category (opencode: "quota exhausted"); they are treated as switchable.

## Development

```sh
npm ci && npm run check   # typecheck, tests, build
bb plugin install path:.
```

MIT licensed. See [CHANGELOG.md](CHANGELOG.md).

---

## По-русски

Плагин не даёт чату BB встать, когда у его модели кончилась квота или сработал лимит: упавший запрос перезапускается по цепочке запасных моделей — в том числе **другого провайдера** — и после ресета лимита чат возвращается на основную модель.

- Цепочка задаётся на чат: `bb fallback set`. Первая запись — основная модель.
- Переключаются только технические ошибки (лимит, квота, перегрузка, 5xx), ошибки содержимого — нет.
- Модель того же провайдера: запрос перезапускается в этом же треде.
- Другой провайдер (`providerId` в записи): BB не умеет менять провайдера треда, поэтому создаётся **тред-преемник** (родитель — исходный тред, то же окружение, сжатая история и упавший запрос). Когда основная модель вернётся, итог преемника придёт в исходный тред.
- Для чатов без цепочки при первой технической ошибке строится цепочка по умолчанию (`autoDefaults`, включено); отключить для чата — `bb fallback off`.
- Проверить без реальной аварии: `bb fallback simulate THREAD_ID --text "..." --cooldown 1`; журнал — `bb fallback log`.

Ограничения: один провайдер на тред; у исходного треда нет видимой пометки о передаче; пока основная модель недоступна, новые сообщения в исходный тред снова уходят в преемника (не больше 3 в час); системные уведомления BB не перезапускаются, треды в `error` плагин не оживляет.
