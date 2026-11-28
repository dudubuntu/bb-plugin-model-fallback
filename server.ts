// bb-plugin-model-fallback — keep a chat running while its primary model is down.
//
// Per chat a chain of models is configured: entry 0 is the primary. On a
// technical failure (rate limit, quota, 5xx, provider refusal) the failed
// request is re-run on the next chain entry and the thread's sticky model moves
// with it, so the conversation continues on the fallback without losing
// context. When the cooldown (or the provider's own rate-limit reset) passes,
// the chat returns to the primary model for the next turns.
//
// BB keeps one provider per thread ("changing providers requires starting a
// new thread"), so every chain entry is a model of the thread's own provider.
import { randomUUID } from "node:crypto";
import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  chainEntrySchema,
  defineSettings,
  parseCategories,
  determineComplexity,
  parseModelSpec,
  BUILTIN_DEFAULT_CHAINS,
  type ChainEntry,
  type ThreadConfig,
} from "./config";
import { createStore, type Store } from "./store";

type TurnFailedEvent = PluginThreadEventPayloads["turn.failed"];
type SdkReasoningLevel = NonNullable<Parameters<BbPluginApi["sdk"]["threads"]["update"]>[0]["reasoningLevel"]>;
type SdkServiceTier = NonNullable<Parameters<BbPluginApi["sdk"]["threads"]["editMessage"]>[0]["serviceTier"]>;

const turnRequestSchema = z.object({
  seq: z.number(),
  requestId: z.string(),
  initiator: z.string().optional().nullable(),
  input: z.array(z.unknown()),
  execution: z.object({
    model: z.string().optional().nullable(),
    reasoningLevel: z.string().optional().nullable(),
    serviceTier: z.string().optional().nullable(),
    permissionMode: z.string().optional().nullable(),
  }).optional().nullable(),
});

const DISGUISED_QUOTA_RE =
  /^\s*(?:⚠\s*)?(?:Individual quota reached\.?|Quota (?:reached|exceeded|exhausted)\.?|Usage limit reached\.?|Rate limit (?:reached|exceeded)\.?|You have reached your (?:usage |individual )?limit\.?)(?:\s|$)/i;
const RESETS_IN_RE =
  /resets in\s+(?:(\d+)\s*d\s*)?(?:(\d+)\s*h\s*)?(?:(\d+)\s*m\s*)?(?:(\d+)\s*s)?/i;

function parseDisguisedQuotaFailure(text: string | null | undefined): { cooldownMinutes: number } | null {
  const trimmed = text?.trim() ?? "";
  if (!trimmed || trimmed.length > 500 || !DISGUISED_QUOTA_RE.test(trimmed)) return null;
  const m = RESETS_IN_RE.exec(trimmed);
  if (!m) return { cooldownMinutes: 10 };
  const days = Number(m[1] ?? 0);
  const hours = Number(m[2] ?? 0);
  const mins = Number(m[3] ?? 0);
  const secs = Number(m[4] ?? 0);
  const totalMins = days * 1440 + hours * 60 + mins + Math.ceil(secs / 60);
  return { cooldownMinutes: Math.max(1, totalMins || 10) };
}

export default async function plugin(bb: BbPluginApi) {
  const settings = defineSettings(bb);
  const store = createStore(bb);
  const inFlight = new Set<string>();
  const stallInFlight = new Set<string>();
  const stallHistory = new Map<string, number[]>();

  async function policy() {
    const raw = await settings.get();
    const values = raw as Record<string, unknown>;
    const stallDetectionEnabled = (values.stallDetectionEnabled as boolean) ?? true;
    const categories = new Set([...parseCategories((values.switchableCategories as string) ?? ""), "quota-exhausted"]);
    if (stallDetectionEnabled) categories.add("stall-timeout");
    return {
      enabled: (values.enabled as boolean) ?? true,
      autoDefaults: (values.autoDefaults as boolean) ?? true,
      maxHandoffsPerHour: (values.maxHandoffsPerHour as number) ?? 3,
      categories,
      cooldownMs: ((values.cooldownMinutes as number) ?? 10) * 60_000,
      fallbackModelLow: (values.fallbackModelLow as string) ?? "muse:muse-ember-1.0",
      fallbackReasoningLow: (values.fallbackReasoningLow as string) ?? "high",
      fallbackModelMedium: (values.fallbackModelMedium as string) ?? "muse:muse-ember-1.0",
      fallbackReasoningMedium: (values.fallbackReasoningMedium as string) ?? "high",
      fallbackModelHigh: (values.fallbackModelHigh as string) ?? "muse:muse-ember-1.0",
      fallbackReasoningHigh: (values.fallbackReasoningHigh as string) ?? "high",
      stallDetectionEnabled,
      stallProviders: parseCategories((values.stallProviders as string) ?? "acp-opencode"),
      stallTimeoutMs: Math.max(1, (values.stallTimeoutMinutes as number) ?? 5) * 60_000,
      stallCommandTimeoutMs: Math.max(2, (values.stallCommandTimeoutMinutes as number) ?? 15) * 60_000,
      stallRetrySameModelAttempts: Math.max(0, (values.stallRetrySameModelAttempts as number) ?? 2),
    };
  }

  function downUntilFor(event: TurnFailedEvent, cooldownMs: number): number {
    const resets = (event.rateLimits?.windows ?? [])
      .filter(w => w.status === "blocked" && typeof w.resetsAtMs === "number" && w.resetsAtMs > 0)
      .map(w => w.resetsAtMs as number);
    return resets.length ? Math.max(...resets) : Date.now() + cooldownMs;
  }

  async function findFailedRequest(threadId: string, requestId: string) {
    const rows = await bb.sdk.threads.events.list({
      threadId,
      types: ["client/turn/requested"],
      order: "desc",
      limit: "10",
    });
    for (const row of rows) {
      const data = row.data as unknown;
      const parsed = turnRequestSchema.safeParse({
        seq: (row as { seq?: number }).seq ?? (data as { seq?: number })?.seq,
        requestId: (data as { requestId?: string })?.requestId,
        initiator: (data as { initiator?: string })?.initiator,
        input: (data as { input?: unknown[] })?.input,
        execution: (data as { execution?: unknown })?.execution,
      });
      if (parsed.success && parsed.data.requestId === requestId) return parsed.data;
    }
    return null;
  }

  async function applySticky(threadId: string, entry: ChainEntry) {
    await bb.sdk.threads.update({
      threadId,
      model: entry.model,
      reasoningLevel: entry.reasoningLevel as SdkReasoningLevel,
    });
  }

  type FailedRequest = { seq: number | null; requestId: string; initiator?: string | null; input: unknown[]; execution?: z.infer<typeof turnRequestSchema>["execution"] };

  async function threadProvider(threadId: string) {
    const thread = await bb.sdk.threads.get({ threadId });
    return thread;
  }

  /** Live thread for an origin: its successor while a handoff record exists, else itself. */
  async function resolveLiveThreadId(threadId: string): Promise<string> {
    const config = await store.config(threadId);
    return config?.handoff?.threadId ?? threadId;
  }

  type Lineage = { id: string; title: string | null; sectionId: string | null; providerId?: string | null };

  /**
   * Walk the origin's ancestors and return the nearest live successor on a
   * fallback path (P' for C's origin C), or null when no ancestor is on
   * fallback. The new successor is parented under that thread so the visible
   * tree (P' → C') mirrors the original (P → C).
   */
  async function findLiveParent(threadId: string, depth = 10): Promise<{ parentId: string; of: string } | null> {
    let cursor: string | null = null;
    try { cursor = (await threadProvider(threadId)).parentThreadId ?? null; } catch { return null; }
    for (let i = 0; i < depth && cursor; i++) {
      const ancestor = cursor;
      const cfg = await store.config(ancestor);
      if (cfg?.handoff?.threadId) return { parentId: cfg.handoff.threadId, of: ancestor };
      try { cursor = (await threadProvider(ancestor)).parentThreadId ?? null; } catch { return null; }
    }
    return null;
  }

  async function readLineage(threadId: string, depth = 10): Promise<Lineage[]> {
    const out: Lineage[] = [];
    let cursor: string | null = null;
    try {
      const t = await threadProvider(threadId);
      cursor = t.parentThreadId ?? null;
    } catch { return out; }
    for (let i = 0; i < depth && cursor; i++) {
      const id = cursor;
      try {
        const t = await threadProvider(id);
        out.push({ id, title: t.title ?? null, sectionId: t.sectionId ?? null, providerId: t.providerId ?? null });
        cursor = t.parentThreadId ?? null;
      } catch { break; }
    }
    return out;
  }

  /** Children of a thread via the SDK list API (parentThreadId filter); empty on error. */
  async function listChildren(threadId: string): Promise<{ id: string }[]> {
    try {
      const res = await bb.sdk.threads.list({ parentThreadId: threadId, limit: 200 } as unknown as Parameters<BbPluginApi["sdk"]["threads"]["list"]>[0]);
      const threads = (res as { threads?: { id: string }[] })?.threads ?? (res as { items?: { id: string }[] })?.items ?? (res as unknown as { id: string }[]) ?? [];
      return Array.isArray(threads) ? threads.map(t => ({ id: t.id })) : [];
    } catch { return []; }
  }

  /** Transcript for a successor on another provider: the original task in full, then the recent tail. */
  async function buildHandoff(threadId: string, title: string | null, failed: FailedRequest, reason: string, meta?: { sectionId?: string | null; liveParentId?: string | null; lineage?: Lineage[] }): Promise<string> {
    const rows = await bb.sdk.threads.events.list({
      threadId,
      types: ["client/turn/requested", "item/completed"],
      order: "desc",
      limit: "40",
    });
    const turns: string[] = [];
    for (const row of rows.reverse()) {
      const data = row.data as Record<string, unknown>;
      if (row.type === "client/turn/requested") {
        const text = ((data.input as { type?: string; text?: string }[]) ?? [])
          .filter(b => b.type === "text").map(b => b.text ?? "").join("\n").trim();
        if (text) turns.push(`User: ${text.slice(0, 2000)}`);
      } else if (row.type === "item/completed") {
        const item = data.item as { type?: string; text?: string } | undefined;
        if (item?.type === "text" && item.text) turns.push(`Assistant: ${item.text.slice(0, 2000)}`);
      }
    }
    const failedText = userText(failed);
    // Изначальное задание целиком: для автоматизационных тредов это первая
    // реплика пользователя, без неё преемник гадает, что делать.
    let originTask = "";
    try {
      const first = rows[0] as unknown as { data?: Record<string, unknown>; type?: string } | undefined;
      if (first?.type === "client/turn/requested") {
        originTask = (((first.data as Record<string, unknown>)?.input as { type?: string; text?: string }[]) ?? [])
          .filter(b => b.type === "text").map(b => b.text ?? "").join("\n").trim().slice(0, 4000);
      }
    } catch { /* noop */ }
    const treeLines = (meta?.lineage ?? []).map((a, i) => `  ${"  ".repeat(i + 1)}${a.title ?? a.id} @thread:${a.id} (секция: ${a.sectionId ?? "—"})`).join("\n");
    return [
      `[model-fallback] Продолжение работы над тредом «${title ?? threadId}» (id: ${threadId}).`,
      `Предыдущая модель временно недоступна (${reason}).`,
      `Секция: ${meta?.sectionId ?? "—"}. Оригинал и преемник связаны как родитель/потомок (${threadId}).`,
      meta?.liveParentId ? `Родитель-преемник: @thread:${meta.liveParentId} — твоё дерево продолжает его дерево.` : "",
      treeLines ? `Дерево предков:\n${treeLines}` : "",
      originTask ? `--- Изначальное задание (целиком) ---\n${originTask}` : "",
      "Автоматизации (bb automation) не привязаны к треду: каждый прогон создаёт новый тред. Чтобы разбудить живой преемник, выполни `bb fallback live ${threadId}` и пиши ему через `bb thread tell <liveId>`.",
      "",
      "--- Недавний контекст ---",
      turns.slice(-8).join("\n\n") || "(нет предыдущих сообщений)",
      "",
      "--- Текущий запрос пользователя ---",
      failedText || "(запрос пуст)",
      "",
      "Не повторяй уже отданные в контексте ответы. Выполни задачу до конца и дай короткий итог: что сделано, что осталось.",
    ].filter(Boolean).join("\n");
  }

  function userText(failed: FailedRequest): string {
    return (failed.input as { type?: string; text?: string }[]).filter(b => b.type === "text").map(b => b.text ?? "").join("\n").trim();
  }

  async function handoffTo(
    thread: Awaited<ReturnType<typeof threadProvider>>,
    config: ThreadConfig,
    pos: number,
    next: ChainEntry,
    failed: FailedRequest,
    reason: string,
    down: number,
    maxPerHour: number,
  ): Promise<{ ok: boolean; detail: string; config?: ThreadConfig }> {
    const recent = (await store.listSwitches(thread.id, 50)).filter(r => r.kind === "handoff" && Date.now() - r.at < 3_600_000);
    if (recent.length >= maxPerHour) return { ok: false, detail: `handoff limit ${maxPerHour}/h reached` };
    const sectionId = thread.sectionId ?? null;
    const liveParent = await findLiveParent(thread.id);
    const parentThreadId = liveParent?.parentId ?? thread.id;
    const lineage = await readLineage(thread.id);
    const prompt = await buildHandoff(thread.id, thread.title ?? null, failed, reason, { sectionId, liveParentId: liveParent?.parentId ?? null, lineage });
    const spawned = await bb.sdk.threads.spawn({
      projectId: thread.projectId,
      environment: thread.environmentId ? { type: "reuse", environmentId: thread.environmentId } : { type: "project-default" },
      providerId: next.providerId!,
      model: next.model,
      reasoningLevel: next.reasoningLevel as SdkReasoningLevel,
      permissionMode: (failed.execution?.permissionMode ?? "full") as Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["permissionMode"],
      parentThreadId,
      sectionId,
      title: `↪ ${thread.title ?? thread.id} · fallback ${next.model}`,
      prompt,
    } as unknown as Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]);
    const updated: ThreadConfig = {
      ...config,
      activeIndex: pos + 1,
      downUntil: down,
      updatedAt: Date.now(),
      handoff: {
        threadId: spawned.id, providerId: next.providerId!, model: next.model, at: Date.now(),
        state: "running", output: null, request: userText(failed).slice(0, 500) || null,
        sectionId, sourceThreadId: thread.id, parentThreadId,
      },
    };
    await store.saveConfig(thread.id, updated);
    // Notify the live parent so it keeps coordinating without waiting.
    if (liveParent && liveParent.parentId !== thread.id) {
      try {
        await bb.sdk.threads.send({
          threadId: liveParent.parentId, mode: "auto",
          input: [{ type: "text", text: `[model-fallback] Ветка @thread:${thread.id} ушла на fallback: преемник @thread:${spawned.id} (${next.providerId}/${next.model}). Дерево P'→C' сохранено: твой новый сабтред — ${spawned.id}.` }],
        } as unknown as Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]);
      } catch (error) {
        bb.log.warn(`handoff notify ${liveParent.parentId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { ok: true, detail: `handed off to ${spawned.id} (${next.providerId}/${next.model}) parent=${parentThreadId} section=${sectionId ?? "none"}`, config: updated };
  }

  async function processFailure(
    event: { threadId: string; requestId: string; errorInfo: { category?: string | null } | null; rateLimits?: TurnFailedEvent["rateLimits"] },
    opts: { simulated?: { failed: FailedRequest; cooldownMinutes?: number } } = {},
  ): Promise<void> {
    if (inFlight.has(event.threadId)) return;
    inFlight.add(event.threadId);
    try {
      const pol = await policy();
      const { enabled, categories, cooldownMs, autoDefaults, maxHandoffsPerHour } = pol;
      if (!enabled) return;
      let config = await store.config(event.threadId);
      if (config && !config.enabled) return;
      if (!config && !autoDefaults) return;

      const category = event.errorInfo?.category ?? "unknown";
      const record = (kind: "switch" | "restore" | "exhausted" | "skip" | "handoff" | "return" | "reparent", fromModel: string, toModel: string, detail: string) => {
        void store.record({
          at: Date.now(), threadId: event.threadId, fromModel, toModel,
          category: event.errorInfo?.category ?? null, requestId: event.requestId, kind, detail,
        });
        bb.log.info(`${kind} ${event.threadId}: ${detail}`);
      };

      if (!categories.has(category.toLowerCase())) {
        if (config) record("skip", "", "", `category ${category} is not switchable`);
        return;
      }
      const failed: FailedRequest | null = opts.simulated?.failed ?? await findFailedRequest(event.threadId, event.requestId);
      if (!failed) {
        record("skip", "", "", "failed request not found in the event log");
        return;
      }
      const thread = await threadProvider(event.threadId);
      // Автоматизационные прогоны эфемерны: каждый запуск создаёт новый тред,
      // кросс-провайдерный хэндоф удваивает шум (↪-треды с усечённым контекстом)
      // и мусорной моделью в цепочке. Упавший прогон остаётся в error, дворник
      // чистит, следующий кросс-прогон делает работу заново.
      if ((thread as { originPluginId?: string | null }).originPluginId === "automations") {
        record("skip", "", "", "automation-origin thread: fallback disabled, leave in error for janitor");
        return;
      }
      const failedModel = failed.execution?.model ?? null;

      const complexity = determineComplexity(failed.execution ?? undefined);
      const targetSpec =
        complexity === "low" ? pol.fallbackModelLow :
        complexity === "high" ? pol.fallbackModelHigh :
        pol.fallbackModelMedium;
      const targetReasoning =
        complexity === "low" ? pol.fallbackReasoningLow :
        complexity === "high" ? pol.fallbackReasoningHigh :
        pol.fallbackReasoningMedium;
      const targetEntry = parseModelSpec(targetSpec, targetReasoning);
      const isSameAsFailed = (targetEntry.providerId ?? thread.providerId) === thread.providerId && targetEntry.model === failedModel;

      if (!config) {
        // Default chain: the thread's own model, then the provider's default fallbacks.
        const defaults = (await store.defaults()) ?? BUILTIN_DEFAULT_CHAINS;
        const provDefaults = defaults[thread.providerId];
        // No builtin chain for this provider: fall back straight to the
        // configured fallback model (cross-provider handoff) instead of
        // leaving the thread without coverage.
        const tail = (!provDefaults || provDefaults.length === 0)
          ? (isSameAsFailed ? [] : [targetEntry])
          : provDefaults.filter(e => e.model !== failedModel || (e.providerId && e.providerId !== thread.providerId));
        const hasTarget = tail.some(
          e => e.model === targetEntry.model && (e.providerId ?? thread.providerId) === (targetEntry.providerId ?? thread.providerId)
        );
        const fullTail = hasTarget || isSameAsFailed ? tail : [...tail, targetEntry];

        if (!failedModel || fullTail.length === 0) return;
        config = {
          enabled: true,
          chain: [{ model: failedModel, reasoningLevel: failed.execution?.reasoningLevel ?? undefined }, ...fullTail].slice(0, 6),
          activeIndex: 0, downUntil: null, updatedAt: Date.now(), fromDefaults: true,
        };
        await store.saveConfig(event.threadId, config);
        record("skip", "", "", `default chain applied: ${config.chain.map(e => (e.providerId ? e.providerId + ":" : "") + e.model).join(" → ")}`);
      }

      const cool = opts.simulated?.cooldownMinutes !== undefined
        ? opts.simulated.cooldownMinutes * 60_000
        : config.cooldownMinutes !== undefined ? config.cooldownMinutes * 60_000 : cooldownMs;
      const down = opts.simulated ? Date.now() + cool : downUntilFor(event as TurnFailedEvent, cool);

      // Chain exhausted (or a handoff refused): instead of leaving the thread in
      // `error` for a human, queue the failed turn to be retried when the limit
      // resets (or after the cooldown). Core's attempt counter bounds the loop:
      // a permanently-broken provider stops being auto-retried after 5 attempts.
      const WAIT_RETRY_MAX_ATTEMPTS = 5;
      const queueWaitRetry = async (why: string): Promise<string> => {
        const attempt = (event as TurnFailedEvent).attemptNumber ?? 1;
        if (attempt > WAIT_RETRY_MAX_ATTEMPTS) return `no wait-retry: attempt ${attempt} exceeds ${WAIT_RETRY_MAX_ATTEMPTS}`;
        const sendAt = Math.max(down, Date.now() + 1_000);
        try {
          await bb.sdk.threads.retry({
            threadId: event.threadId,
            turnRequestId: event.requestId,
            sendAt,
            reason: `model-fallback: ${why}`,
          });
          return `queued auto-retry at ${new Date(sendAt).toISOString()}`;
        } catch (error) {
          return `wait-retry failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      };

      let pos = failedModel ? config.chain.findIndex(entry => entry.model === failedModel && (!entry.providerId || entry.providerId === thread.providerId)) : -1;
      if (pos < 0) pos = Math.min(config.activeIndex, config.chain.length - 1);
      const active = config.chain[pos];
      // The failed model is only reached via the chain index; a handoff in flight means we're already off-primary.
      if (config.handoff?.state === "running") {
        record("skip", "", "", `successor ${config.handoff.threadId} is already running`);
        return;
      }
      // The origin's failed turn may be just BB's "child completed/failed" notice about our own
      // successor. Re-running it would spawn a second successor; the result is delivered on return.
      const lastHandoff = config.handoff;
      if (lastHandoff && userText(failed).includes(lastHandoff.threadId)) {
        record("skip", active.model, "", `notice about successor ${lastHandoff.threadId} deferred until the primary returns`);
        return;
      }
      if (config.fromDefaults) {
        const hasTarget = config.chain.some(
          e => e.model === targetEntry.model && (e.providerId ?? thread.providerId) === (targetEntry.providerId ?? thread.providerId)
        );
        if (!hasTarget && !isSameAsFailed) {
          config.chain.push(targetEntry);
          await store.saveConfig(event.threadId, config);
        }
      }
      const ancestorProviders = new Set<string>([thread.providerId]);
      if (thread.parentThreadId) {
        for (const a of await readLineage(event.threadId)) {
          if (a.providerId) ancestorProviders.add(a.providerId);
        }
      }
      let nextIdx = pos + 1;
      while (nextIdx < config.chain.length) {
        const cand = config.chain[nextIdx];
        if (cand.providerId && cand.providerId !== thread.providerId && ancestorProviders.has(cand.providerId)) {
          nextIdx += 1;
          continue;
        }
        break;
      }
      const next = config.chain[nextIdx];
      if (!active || !next) {
        const tail = await queueWaitRetry(`chain exhausted after ${active?.model ?? failedModel ?? "?"} (${category})`);
        record("exhausted", active?.model ?? failedModel ?? "", "", `chain exhausted after ${active?.model ?? failedModel ?? "?"} (${category}); ${tail}`);
        return;
      }

      if (next.providerId && next.providerId !== thread.providerId) {
        const res = await handoffTo(thread, config, nextIdx - 1, next, failed, `${category}, ${active.model}`, down, maxHandoffsPerHour);
        if (!res.ok) {
          const tail = await queueWaitRetry(res.detail);
          record("skip", active.model, `${next.providerId}:${next.model}`, `${res.detail}; ${tail}`);
          return;
        }
        record("handoff", active.model, `${next.providerId}:${next.model}`, res.detail);
        return;
      }

      await applySticky(event.threadId, next);
      // Never revive a thread on its own: BB's system notices (child completed/failed) are not replayed, and a
      // thread that was already in `error` when the chain was set only re-runs turns a human sent.
      const replay = failed.initiator === "user" || (failed.initiator === "agent" && !config.deadAtSet);
      if (!replay) {
        await store.saveConfig(event.threadId, { ...config, activeIndex: nextIdx, downUntil: down, updatedAt: Date.now() });
        record("switch", active.model, next.model, `category ${category}; model moved to ${next.model}, request NOT replayed (initiator ${failed.initiator ?? "?"}${config.deadAtSet ? ", thread was in error when armed" : ""})`);
        return;
      }
      let rerun = "editMessage";
      const sendFresh = () => bb.sdk.threads.send({
        threadId: event.threadId,
        mode: "auto",
        input: failed.input as Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]["input"],
        model: next.model,
        reasoningLevel: next.reasoningLevel as SdkReasoningLevel,
        serviceTier: next.serviceTier as SdkServiceTier,
        permissionMode: failed.execution?.permissionMode as Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]["permissionMode"],
      });
      if (failed.seq === null) {
        rerun = "send";
        await sendFresh();
      } else {
        try {
          await bb.sdk.threads.editMessage({
            threadId: event.threadId,
            operationId: randomUUID(),
            expectedRequestSequence: failed.seq,
            input: failed.input as Parameters<BbPluginApi["sdk"]["threads"]["editMessage"]>[0]["input"],
            model: next.model,
            reasoningLevel: next.reasoningLevel as SdkReasoningLevel,
            serviceTier: next.serviceTier as SdkServiceTier,
            permissionMode: failed.execution?.permissionMode as Parameters<BbPluginApi["sdk"]["threads"]["editMessage"]>[0]["permissionMode"],
          });
        } catch (error) {
          // Agent-initiated turns (and some providers) are not editable; re-submit as a fresh message.
          rerun = `send (${error instanceof Error ? error.message : String(error)})`;
          await sendFresh();
        }
      }

      await store.saveConfig(event.threadId, { ...config, activeIndex: nextIdx, downUntil: down, updatedAt: Date.now() });
      record("switch", active.model, next.model, `category ${category}; continuing on ${next.model} via ${rerun}`);
    } catch (error) {
      bb.log.error(`model-fallback failed on ${event.threadId}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      inFlight.delete(event.threadId);
    }
  }

  async function handleTurnFailed(event: TurnFailedEvent): Promise<void> {
    await processFailure(event);
  }

  bb.events.on("turn.failed", handleTurnFailed);

  async function restorePrimary(threadId: string, config: ThreadConfig): Promise<void> {
    const primary = config.chain[0];
    const thread = await bb.sdk.threads.get({ threadId });
    if (!primary.providerId || primary.providerId === thread.providerId) await applySticky(threadId, primary);
    const handoff = config.handoff ?? null;
    await store.saveConfig(threadId, { ...config, activeIndex: 0, downUntil: null, handoff: null, updatedAt: Date.now() });
    await store.record({
      at: Date.now(), threadId, fromModel: config.chain[config.activeIndex]?.model ?? "", toModel: primary.model,
      category: null, requestId: "", kind: "restore", detail: "cooldown passed; returned to the primary model",
    });
    bb.log.info(`restore ${threadId}: back to ${primary.model}`);
    if (handoff) {
      const note = handoff.state === "done"
        ? `Итог преемника:\n${(handoff.output ?? "(пусто)").slice(0, 4000)}`
        : handoff.state === "failed" ? "Преемник завершился с ошибкой — проверь его тред." : "Преемник ещё не закончил — смотри его тред.";
      await bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [{ type: "text", text:
          `[model-fallback] Основная модель (${primary.model}) снова доступна. Пока она была недоступна, работу продолжил ` +
          `тред-преемник @thread:${handoff.threadId} (${handoff.providerId}/${handoff.model}).\n` +
          (handoff.request ? `Запрос, на котором ты упал: «${handoff.request}»\n` : "") +
          `${note}\n\nПродолжай с этого места: проверь результат преемника и доведи работу до конца.` }],
        model: primary.model,
        reasoningLevel: primary.reasoningLevel as SdkReasoningLevel,
      } as Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]);
      await store.record({
        at: Date.now() + 1, threadId, fromModel: `${handoff.providerId}:${handoff.model}`, toModel: primary.model,
        category: null, requestId: "", kind: "return", detail: `returned to ${threadId} from successor ${handoff.threadId} (${handoff.state})`,
      });
      // Re-parent the successor's subtree back under the origin so the tree is whole again.
      // Children move with their own descendants (core moves the whole subtree on parentThreadId change).
      const moved: string[] = [];
      for (const child of await listChildren(handoff.threadId)) {
        if (child.id === threadId) continue;
        try {
          await bb.sdk.threads.update({ threadId: child.id, parentThreadId: threadId });
          moved.push(child.id);
        } catch (error) {
          bb.log.warn(`reparent ${child.id} under ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (moved.length) {
        await store.record({
          at: Date.now() + 2, threadId, fromModel: handoff.threadId, toModel: threadId,
          category: null, requestId: "", kind: "reparent",
          detail: `re-parented ${moved.length} child(ren) from successor ${handoff.threadId} to origin ${threadId}: ${moved.join(", ")}`,
        });
        bb.log.info(`reparent ${threadId}: ${moved.length} child(ren) back from ${handoff.threadId}`);
      }
      // Successor is a leaf now: archive it as history (never delete).
      const remaining = await listChildren(handoff.threadId);
      if (remaining.length === 0) {
        try { await bb.sdk.threads.archive({ threadId: handoff.threadId }); } catch (error) {
          bb.log.warn(`archive successor ${handoff.threadId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }

  // Successor lifecycle: remember its final answer so the origin thread gets it back.
  async function markSuccessor(successorId: string, state: "done" | "failed", output: string | null) {
    for (const { threadId, config } of await store.listConfigs()) {
      if (config.handoff?.threadId !== successorId || config.handoff.state !== "running") continue;
      await store.saveConfig(threadId, { ...config, handoff: { ...config.handoff, state, output } });
    }
  }
  const disguisedIdleHandled = new Set<string>();
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    const disguised = parseDisguisedQuotaFailure(lastAssistantText);
    if (disguised) {
      void (async () => {
        const rows = await bb.sdk.threads.events.list({
          threadId: thread.id,
          types: ["client/turn/requested"],
          order: "desc",
          limit: "5",
        });
        for (const row of rows) {
          const data = row.data as unknown;
          const parsed = turnRequestSchema.safeParse({
            seq: (row as { seq?: number }).seq ?? (data as { seq?: number })?.seq,
            requestId: (data as { requestId?: string })?.requestId,
            initiator: (data as { initiator?: string })?.initiator,
            input: (data as { input?: unknown[] })?.input,
            execution: (data as { execution?: unknown })?.execution,
          });
          if (!parsed.success || parsed.data.initiator === "system") continue;
          const key = `${thread.id}:${parsed.data.requestId}`;
          if (disguisedIdleHandled.has(key)) return;
          disguisedIdleHandled.add(key);
          await processFailure(
            { threadId: thread.id, requestId: parsed.data.requestId, errorInfo: { category: "quota-exhausted" }, rateLimits: null },
            { simulated: { failed: parsed.data, cooldownMinutes: disguised.cooldownMinutes } },
          );
          return;
        }
      })().catch(error => bb.log.warn(`idle-quota ${thread.id}: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    void markSuccessor(thread.id, "done", lastAssistantText).catch(() => {});
    void store.config(thread.id).then(c => { if (c?.deadAtSet) return store.saveConfig(thread.id, { ...c, deadAtSet: undefined }); }).catch(() => {});
  });
  bb.events.on("thread.failed", ({ thread }) => { void markSuccessor(thread.id, "failed", null).catch(() => {}); });

  // Sweep: periodically return recovered chats to their primary model.
  bb.background.schedule("restore-primary", "*/2 * * * *", async () => {
    const { enabled } = await policy();
    if (!enabled) return;
    const now = Date.now();
    for (const { threadId, config } of await store.listConfigs()) {
      if (!config.enabled || config.activeIndex === 0) continue;
      if (config.downUntil && config.downUntil > now) continue;
      if (config.handoff?.state === "running" && now - config.handoff.at < 6 * 3_600_000) continue;
      try {
        await restorePrimary(threadId, config);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        bb.log.warn(`restore-primary ${threadId}: ${msg}`);
        if (/HTTP 400|not available|model catalog/i.test(msg)) {
          await store.saveConfig(threadId, { ...config, downUntil: now + 6 * 3_600_000, updatedAt: now }).catch(() => {});
        }
      }
    }
  });

  function isCommandInFlight(events: Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>): boolean {
    const completedIds = new Set<string>();
    for (const ev of events) {
      const raw = ev as unknown as {
        type: string;
        itemId?: string | null;
        itemKind?: string | null;
        data?: { item?: { id?: string; type?: string } };
      };
      const itemId = raw.itemId ?? raw.data?.item?.id ?? null;
      const itemKind = raw.itemKind ?? raw.data?.item?.type ?? null;
      if (raw.type === "item/completed" && itemId) {
        completedIds.add(itemId);
      } else if (raw.type === "item/started" && itemKind === "commandExecution") {
        if (!itemId || !completedIds.has(itemId)) return true;
      }
    }
    return false;
  }

  async function detectStalledThreads(): Promise<void> {
    const pol = await policy();
    if (!pol.enabled || !pol.stallDetectionEnabled) return;
    const threads = await bb.sdk.threads.list({ limit: 200 });
    const now = Date.now();
    for (const t of threads) {
      if (t.status !== "active") continue;
      if (t.hasPendingInteraction) continue;
      if (t.activity && (
        (t.activity.activeBackgroundAgentCount ?? 0) > 0 ||
        (t.activity.activeWorkflowCount ?? 0) > 0
      )) continue;
      if (!pol.stallProviders.has("*") && !pol.stallProviders.has(t.providerId.toLowerCase())) continue;
      if (inFlight.has(t.id) || stallInFlight.has(t.id)) continue;

      const cfg = await store.config(t.id);
      if (cfg && !cfg.enabled) continue;

      const events = await bb.sdk.threads.events.list({ threadId: t.id, order: "desc", limit: "20" });
      if (!events.length) continue;
      const latest = events[0];
      if (latest.type === "turn/completed") continue;

      const lastEventAt = typeof latest.createdAt === "number" ? latest.createdAt : Date.parse(String(latest.createdAt ?? ""));
      if (!Number.isFinite(lastEventAt)) continue;

      const cmdInFlight = isCommandInFlight(events);
      const timeoutMs = cmdInFlight ? pol.stallCommandTimeoutMs : pol.stallTimeoutMs;
      const stalledMs = now - lastEventAt;
      if (stalledMs < timeoutMs) continue;

      const recentStalls = (stallHistory.get(t.id) ?? []).filter(ts => now - ts < 3_600_000);
      if (recentStalls.length >= 3) continue;

      stallInFlight.add(t.id);
      try {
        const freshEvents = await bb.sdk.threads.events.list({ threadId: t.id, order: "desc", limit: "20" });
        const freshLatest = freshEvents[0];
        if (!freshLatest || freshLatest.type === "turn/completed") continue;
        const freshAt = typeof freshLatest.createdAt === "number" ? freshLatest.createdAt : Date.parse(String(freshLatest.createdAt ?? ""));
        if (Number.isFinite(freshAt) && Date.now() - freshAt < timeoutMs) continue;

        let latestReq: FailedRequest | null = null;
        const reqRows = await bb.sdk.threads.events.list({
          threadId: t.id,
          types: ["client/turn/requested"],
          order: "desc",
          limit: "5",
        });
        for (const row of reqRows) {
          const data = row.data as unknown;
          const parsed = turnRequestSchema.safeParse({
            seq: (row as { sequence?: number; seq?: number }).sequence ?? (row as { seq?: number }).seq ?? (data as { seq?: number })?.seq,
            requestId: (data as { requestId?: string })?.requestId,
            initiator: (data as { initiator?: string })?.initiator,
            input: (data as { input?: unknown[] })?.input,
            execution: (data as { execution?: unknown })?.execution,
          });
          if (parsed.success) { latestReq = parsed.data; break; }
        }

        const stalledMins = Math.round(stalledMs / 60_000);
        const phase = cmdInFlight ? "commandExecution" : "model/stream";
        bb.log.warn(`stall ${t.id} (${t.providerId}): no events for ${stalledMins}m during ${phase}; stopping and recovering`);
        await store.record({
          at: Date.now(),
          threadId: t.id,
          fromModel: latestReq?.execution?.model ?? "",
          toModel: "",
          category: "stall-timeout",
          requestId: latestReq?.requestId ?? `stall_${Date.now()}`,
          kind: "stall",
          detail: `no events for ${stalledMins}m during ${phase}; stopping`,
        });

        const priorStallsCount = recentStalls.length;
        recentStalls.push(Date.now());
        stallHistory.set(t.id, recentStalls);

        await bb.sdk.threads.stop({ threadId: t.id });
        for (let i = 0; i < 10; i++) {
          await new Promise(r => setTimeout(r, 300));
          const cur = await bb.sdk.threads.get({ threadId: t.id });
          if (cur.status !== "active") break;
        }

        if (!latestReq) continue;
        const hasProgress = freshEvents.some(e => {
          const seq = (e as { sequence?: number; seq?: number }).sequence ?? (e as { seq?: number }).seq ?? 0;
          return seq > (latestReq!.seq ?? 0) && e.type === "item/completed";
        });
        const recoveryReq: FailedRequest = hasProgress
          ? {
              ...latestReq,
              seq: null,
              input: [{
                type: "text",
                text: `Предыдущий шаг завис без ответа (${stalledMins} мин) и был автоматически остановлен. Проверь текущее состояние и продолжай с места остановки.`,
                mentions: [],
              }],
            }
          : latestReq;

        if (priorStallsCount < pol.stallRetrySameModelAttempts) {
          const sameModel = recoveryReq.execution?.model ?? undefined;
          const canReplay = recoveryReq.initiator === "user" || recoveryReq.initiator === "agent";
          if (canReplay) {
            const sendSame = () => bb.sdk.threads.send({
              threadId: t.id,
              mode: "auto",
              input: recoveryReq.input as Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]["input"],
              model: sameModel,
              reasoningLevel: recoveryReq.execution?.reasoningLevel as SdkReasoningLevel,
              serviceTier: recoveryReq.execution?.serviceTier as SdkServiceTier,
              permissionMode: recoveryReq.execution?.permissionMode as Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]["permissionMode"],
            });
            let method = "send";
            if (recoveryReq.seq !== null) {
              try {
                await bb.sdk.threads.editMessage({
                  threadId: t.id,
                  operationId: randomUUID(),
                  expectedRequestSequence: recoveryReq.seq,
                  input: recoveryReq.input as Parameters<BbPluginApi["sdk"]["threads"]["editMessage"]>[0]["input"],
                  model: sameModel,
                  reasoningLevel: recoveryReq.execution?.reasoningLevel as SdkReasoningLevel,
                  serviceTier: recoveryReq.execution?.serviceTier as SdkServiceTier,
                  permissionMode: recoveryReq.execution?.permissionMode as Parameters<BbPluginApi["sdk"]["threads"]["editMessage"]>[0]["permissionMode"],
                });
                method = "editMessage";
              } catch {
                await sendSame();
              }
            } else {
              await sendSame();
            }
            const attempt = priorStallsCount + 1;
            const detail = `restarted on same model ${sameModel ?? "?"} via ${method} (attempt ${attempt}/${pol.stallRetrySameModelAttempts})`;
            bb.log.info(`stall-restart ${t.id}: ${detail}`);
            await store.record({
              at: Date.now(),
              threadId: t.id,
              fromModel: sameModel ?? "",
              toModel: sameModel ?? "",
              category: "stall-timeout",
              requestId: recoveryReq.requestId,
              kind: "stall",
              detail,
            });
          }
          continue;
        }

        await processFailure(
          {
            threadId: t.id,
            requestId: recoveryReq.requestId,
            errorInfo: { category: "stall-timeout" },
            rateLimits: null,
          } as unknown as TurnFailedEvent,
          { simulated: { failed: recoveryReq, cooldownMinutes: Math.round(pol.cooldownMs / 60_000) } },
        );
      } catch (error) {
        bb.log.warn(`stall recovery ${t.id}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        stallInFlight.delete(t.id);
      }
    }
  }

  bb.background.schedule("detect-stalls", "*/2 * * * *", async () => {
    await detectStalledThreads();
  });

  bb.events.on("thread.deleted", ({ thread }) => { void store.clearConfig(thread.id); });

  async function validateChain(threadId: string, chain: ChainEntry[]): Promise<void> {
    const thread = await bb.sdk.threads.get({ threadId });
    const hostId = thread.environmentId ? undefined : (await bb.sdk.system.config()).primaryHostId ?? "";
    const catalogs = new Map<string, Awaited<ReturnType<BbPluginApi["sdk"]["providers"]["models"]>>>();
    for (const entry of chain) {
      const providerId = entry.providerId ?? thread.providerId;
      if (entry.providerId === thread.providerId) delete entry.providerId;
      if (!catalogs.has(providerId)) {
        catalogs.set(providerId, thread.environmentId
          ? await bb.sdk.providers.models({ environmentId: thread.environmentId, providerId })
          : await bb.sdk.providers.models({ hostId: hostId ?? "", providerId }));
      }
      const model = catalogs.get(providerId)!.models.find(m => m.model === entry.model);
      if (!model) {
        throw new Error(
          `Model ${entry.model} is not available in the ${providerId} catalog. Same-provider entries stay in this chat; ` +
          `entries with "providerId" of another provider continue in a successor thread.`,
        );
      }
      const efforts = (model.supportedReasoningEfforts ?? []).map(e => e.reasoningEffort as string);
      if (entry.reasoningLevel && efforts.length && !efforts.includes(entry.reasoningLevel)) {
        entry.reasoningLevel = (model.defaultReasoningEffort as string) ?? efforts[0];
      }
      if (!entry.reasoningLevel) entry.reasoningLevel = model.defaultReasoningEffort as string;
    }
    const seen = new Set<string>();
    for (const entry of chain) {
      const key = `${entry.providerId ?? ""}:${entry.model}`;
      if (seen.has(key)) throw new Error(`Duplicate model in the chain: ${entry.model}.`);
      seen.add(key);
    }
    if (chain[0].providerId) throw new Error("The primary (first) entry must be a model of this chat's own provider.");
  }

  const setConfigInput = z.object({
    enabled: z.boolean().optional(),
    chain: z.array(chainEntrySchema).min(2).max(6),
    cooldownMinutes: z.number().min(0).max(1440).optional(),
  });

  async function setConfig(threadId: string, raw: unknown, enabled?: boolean): Promise<ThreadConfig> {
    const parsed = setConfigInput.parse(raw);
    await bb.sdk.threads.get({ threadId });
    const chain = parsed.chain.map(entry => ({ ...entry }));
    await validateChain(threadId, chain);
    const old = await store.config(threadId);
    const armedThread = await bb.sdk.threads.get({ threadId });
    const config: ThreadConfig = {
      deadAtSet: armedThread.status === "error" ? true : undefined,
      enabled: enabled ?? parsed.enabled ?? old?.enabled ?? true,
      chain,
      activeIndex: 0,
      downUntil: null,
      updatedAt: Date.now(),
      cooldownMinutes: parsed.cooldownMinutes ?? old?.cooldownMinutes,
    };
    await store.saveConfig(threadId, config);
    await applySticky(threadId, chain[0]).catch(error =>
      bb.log.warn(`set ${threadId}: could not apply the primary model: ${error instanceof Error ? error.message : String(error)}`));
    return config;
  }

  const usage = [
    "Usage:",
    "  bb fallback status THREAD_ID [--json]",
    "  bb fallback set THREAD_ID CHAIN_JSON [--json]",
    "  bb fallback on THREAD_ID [--json]",
    "  bb fallback off THREAD_ID [--json]",
    "  bb fallback reset THREAD_ID [--json]",
    "  bb fallback clear THREAD_ID [--json]",
    "  bb fallback log [THREAD_ID] [--json]",
    "  bb fallback defaults [show|set JSON|reset] [--json]",
    "  bb fallback simulate THREAD_ID --text TEXT [--cooldown MIN]   (test: pretend the active model hit its quota)",
    "  bb fallback live THREAD_ID [--json]   (print the live thread id: successor while on fallback)",
    "  bb fallback tree THREAD_ID [--json]   (print the ancestor tree with fallback successors)",
    "",
    "CHAIN_JSON example (primary first, same provider as the chat):",
    '  {"enabled":true,"chain":[{"model":"claude-sonnet-5-5"},{"model":"claude-haiku-5-5"}]}',
  ].join("\n");

  bb.cli.register({
    name: "fallback",
    summary: "Per-chat model fallback chain: continue on a fallback while the primary model is unavailable",
    commands: [
      { name: "status", summary: "Show the chain and current state for a chat", usage: "bb fallback status THREAD_ID [--json]" },
      { name: "set", summary: "Set the fallback chain for a chat", usage: "bb fallback set THREAD_ID CHAIN_JSON [--json]" },
      { name: "on", summary: "Enable model fallback for a chat", usage: "bb fallback on THREAD_ID [--json]" },
      { name: "off", summary: "Disable model fallback for a chat", usage: "bb fallback off THREAD_ID [--json]" },
      { name: "reset", summary: "Return the chat to its primary model now", usage: "bb fallback reset THREAD_ID [--json]" },
      { name: "clear", summary: "Remove the chat's fallback configuration", usage: "bb fallback clear THREAD_ID [--json]" },
      { name: "log", summary: "Show recent model switches across all chats, or for one chat", usage: "bb fallback log [THREAD_ID] [--json]" },
      { name: "defaults", summary: "Show/set/reset the default fallback chains per provider", usage: "bb fallback defaults [show|set JSON|reset] [--json]" },
      { name: "simulate", summary: "Pretend the active model hit quota, to test a chain", usage: "bb fallback simulate THREAD_ID --text TEXT [--cooldown MIN]" },
      { name: "live", summary: "Print the live thread id for an origin (successor on fallback)", usage: "bb fallback live THREAD_ID [--json]" },
      { name: "tree", summary: "Show the ancestor tree with fallback successors", usage: "bb fallback tree THREAD_ID [--json]" },
    ],
    async run(input: unknown) {
      const argv = Array.isArray(input)
        ? (input as string[])
        : Array.isArray((input as { argv?: string[] })?.argv)
          ? ((input as { argv: string[] }).argv)
          : [];
      const isJson = argv.includes("--json");
      const flagValue = (name: string): string | null => {
        const i = argv.indexOf(name);
        return i >= 0 && i < argv.length - 1 ? argv[i + 1] : null;
      };
      const clean = argv.filter(
        (k, i) => k !== "--json" && !k.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--") && argv[i - 1] !== "--json"),
      );
      const command = clean[0];
      const arg1 = clean[1];
      const arg2 = clean[2];
      const reply = (data: unknown, text: string) => ({ exitCode: 0, stdout: isJson ? JSON.stringify(data) : text });
      try {
        switch (command) {
          case "status": {
            if (!arg1) break;
            const config = await store.config(arg1);
            const thread = await bb.sdk.threads.get({ threadId: arg1 });
            const view = { threadId: arg1, providerId: thread.providerId, status: thread.status, config };
            return reply(view, config
              ? `${arg1} [${thread.providerId}] ${config.enabled ? "on" : "off"} · ` +
                `${config.chain.map((e, i) => { const n = (e.providerId ? e.providerId + ":" : "") + e.model; return i === config.activeIndex ? `[${n}]` : n; }).join(" → ")}` +
                (config.fromDefaults ? " (default chain)" : "") +
                (config.handoff ? `\nsuccessor: ${config.handoff.threadId} ${config.handoff.state} (${config.handoff.providerId}/${config.handoff.model})` : "") +
                (config.downUntil && config.downUntil > Date.now()
                  ? `\nprimary considered down until ${new Date(config.downUntil).toLocaleTimeString()}`
                  : "")
              : `${arg1} [${thread.providerId}] has no fallback chain. Set one with "bb fallback set".`);
          }
          case "set": {
            if (!arg1 || !arg2) break;
            const config = await setConfig(arg1, JSON.parse(arg2));
            return reply(config, `Fallback chain for ${arg1}: ${config.chain.map(e => e.model).join(" → ")}`);
          }
          case "on":
          case "off": {
            if (!arg1) break;
            const old = await store.config(arg1);
            if (!old) throw new Error('No fallback chain for this chat yet. Set one with "bb fallback set".');
            const config = await setConfig(arg1, { chain: old.chain }, command === "on");
            return reply(config, `Fallback ${command === "on" ? "enabled" : "disabled"} for ${arg1}.`);
          }
          case "reset": {
            if (!arg1) break;
            const config = await store.config(arg1);
            if (!config) throw new Error("No fallback chain for this chat.");
            await restorePrimary(arg1, config);
            return reply({ ok: true }, `${arg1} is back on ${config.chain[0].model}.`);
          }
          case "clear": {
            if (!arg1) break;
            await store.clearConfig(arg1);
            return reply({ ok: true }, `Cleared the fallback chain for ${arg1}.`);
          }
          case "defaults": {
            if (arg1 === "set") {
              if (!arg2) break;
              await store.saveDefaults(JSON.parse(arg2));
            } else if (arg1 === "reset") await store.saveDefaults(null);
            const current = (await store.defaults()) ?? BUILTIN_DEFAULT_CHAINS;
            return reply(current, Object.entries(current)
              .map(([p, c]) => `${p}: <own model> → ${c.map(e => (e.providerId ? e.providerId + ":" : "") + e.model).join(" → ")}`).join("\n"));
          }
          case "simulate": {
            const text = flagValue("--text");
            if (!arg1 || !text) break;
            const thread = await bb.sdk.threads.get({ threadId: arg1 });
            const last = await bb.sdk.threads.events.list({ threadId: arg1, types: ["client/turn/requested"], order: "desc", limit: "1" });
            const exec = (last[0]?.data as { execution?: z.infer<typeof turnRequestSchema>["execution"] } | undefined)?.execution ?? null;
            const cfg = await store.config(arg1);
            const model = cfg ? cfg.chain[cfg.activeIndex]?.model : exec?.model;
            await processFailure(
              { threadId: arg1, requestId: "simulated", errorInfo: { category: "quota-exhausted" }, rateLimits: null },
              { simulated: {
                failed: { seq: null, requestId: "simulated", input: [{ type: "text", text }], execution: { ...(exec ?? {}), model } },
                cooldownMinutes: flagValue("--cooldown") ? Number(flagValue("--cooldown")) : 1,
              } },
            );
            void thread;
            return reply({ ok: true }, `Simulated quota failure on ${arg1}; see "bb fallback log ${arg1}".`);
          }
          case "live": {
            if (!arg1) break;
            const liveId = await resolveLiveThreadId(arg1);
            const cfg = await store.config(arg1);
            const view = { origin: arg1, live: liveId, onFallback: cfg?.handoff != null, successor: cfg?.handoff ?? null };
            return reply(view, liveId);
          }
          case "tree": {
            if (!arg1) break;
            const lineage2 = await readLineage(arg1);
            const root = await threadProvider(arg1);
            const rows2 = [{ id: arg1, title: root.title ?? null, sectionId: root.sectionId ?? null, live: await resolveLiveThreadId(arg1) }];
            for (const a of lineage2) rows2.push({ id: a.id, title: a.title, sectionId: a.sectionId, live: await resolveLiveThreadId(a.id) });
            const text = rows2.map(r => `${r.id} live=${r.live} section=${r.sectionId ?? "-"} ${r.title ?? ""}`).join("\n");
            return reply(rows2, text);
          }
          case "log": {
            const rows = await store.listSwitches(arg1, 20);
            return reply(rows, rows.length
              ? rows.map(r => `${new Date(r.at).toISOString()} ${r.threadId} ${r.kind}: ${r.fromModel || "?"} → ${r.toModel || "?"}${r.detail ? ` (${r.detail})` : ""}`).join("\n")
              : "No model switches recorded.");
          }
          case undefined:
          case "help":
          case "--help":
            return { exitCode: 0, stdout: usage };
        }
      } catch (error) {
        return { exitCode: 1, stderr: error instanceof Error ? error.message : "Invalid request" };
      }
      return { exitCode: 1, stderr: usage };
    },
  });

  bb.log.info("loaded");
}
