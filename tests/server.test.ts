import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import plugin from "../server";
import { determineComplexity, parseModelSpec } from "../config";

type TurnFailedEvent = PluginThreadEventPayloads["turn.failed"];
type ErrorCategory = NonNullable<TurnFailedEvent["errorInfo"]>["category"];

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of disposers.splice(0)) await dispose(); vi.restoreAllMocks(); });

const a = { model: "model-a", reasoningLevel: "medium" };
const b = { model: "model-b", reasoningLevel: "medium" };
const c = { model: "model-c", reasoningLevel: "medium" };

async function setup(chain = [a, b, c]) {
  const { bb, harness } = createFakePluginHost({ pluginId: "model-fallback" });
  const stub = harness.inspection.sdk.stub;
  stub("threads.get", async ({ threadId }: { threadId: string }) => ({
    id: threadId, projectId: "project", environmentId: "env", providerId: "codex", status: "idle",
  }));
  stub("environments.get", async () => ({ id: "env", hostId: "host", projectId: "project", path: "/workspace" }));
  stub("providers.models", async () => ({
    models: [a, b, c].map(m => ({
      model: m.model, displayName: m.model,
      supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }],
      defaultReasoningEffort: "medium",
    })),
  }));
  let sticky = "model-a";
  stub("threads.update", async ({ model }: { model: string }) => { sticky = model; return {}; });
  stub("threads.editMessage", async () => ({ ok: true }));
  stub("threads.send", async () => ({}));
  stub("threads.retry", async () => ({ delivery: "queued" }));
  stub("threads.events.list", async () => [{
    type: "client/turn/requested", seq: 5,
    data: {
      requestId: "creq_1",
      initiator: "user",
      input: [{ type: "text", text: "Question", mentions: [] }],
      execution: { model: sticky, reasoningLevel: "medium", serviceTier: "default", permissionMode: "accept-edits" },
    },
  }]);
  await plugin(bb);
  disposers.push(() => harness.lifecycle.dispose());
  const cli = (argv: string[]) => harness.behavior.runCli(argv);
  await cli(["set", "t1", JSON.stringify({ enabled: true, chain })]);
  return { harness, cli, stub };
}

const failedTurn = (overrides: { category?: ErrorCategory; requestId?: string; attemptNumber?: number } = {}): TurnFailedEvent => ({
  threadId: "t1",
  requestId: overrides.requestId ?? "creq_1",
  turnId: null,
  errorInfo: { category: overrides.category ?? "rate-limit", httpStatusCode: 429, providerCode: null },
  inputAccepted: false,
  rateLimits: null,
  attemptNumber: overrides.attemptNumber ?? 1,
});

function updates(harness: { inspection: { sdk: { callsTo(path: string): unknown[][] } } }) {
  return harness.inspection.sdk.callsTo("threads.update").map(args => args[0] as { model: string });
}
function edits(harness: { inspection: { sdk: { callsTo(path: string): unknown[][] } } }) {
  return harness.inspection.sdk.callsTo("threads.editMessage").map(args => args[0] as { model: string; expectedRequestSequence: number });
}

it("switches to the fallback model and re-runs the failed request", async () => {
  const { harness, cli } = await setup();
  const baseline = updates(harness).length;
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn());
  expect(updates(harness).slice(baseline).map(u => u.model)).toEqual(["model-b"]);
  expect(edits(harness)).toHaveLength(1);
  expect(edits(harness)[0].model).toBe("model-b");
  expect(edits(harness)[0].expectedRequestSequence).toBe(5);
  const status = JSON.parse((await cli(["status", "t1", "--json"])).stdout) as { config: { activeIndex: number } };
  expect(status.config.activeIndex).toBe(1);
});

it("re-submits with threads.send when the turn is not editable", async () => {
  const { harness } = await setup();
  harness.inspection.sdk.stub("threads.editMessage", async () => {
    throw new Error("HTTP 409: The selected request is not an editable user turn");
  });
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn());
  expect(edits(harness)).toHaveLength(1);
  const sends = harness.inspection.sdk.callsTo("threads.send");
  expect(sends).toHaveLength(1);
  expect((sends[0][0] as { model: string }).model).toBe("model-b");
});

it("walks the chain on repeated failures and stops when exhausted", async () => {
  const { harness, cli } = await setup([a, b]);
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn());
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn());
  expect(edits(harness)).toHaveLength(1);
  const log = (await cli(["log", "t1", "--json"])).stdout as string;
  expect(log).toContain("exhausted");
});

it("leaves content errors alone", async () => {
  const { harness } = await setup();
  const baseline = updates(harness).length;
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn({ category: "bad-request" }));
  expect(edits(harness)).toHaveLength(0);
  expect(updates(harness)).toHaveLength(baseline);
});

it("returns to the primary model after the cooldown", async () => {
  const { harness, cli } = await setup([a, b]);
  await harness.behavior.setSettings({ cooldownMinutes: 0 });
  const baseline = updates(harness).length;
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn());
  const config = JSON.parse((await cli(["status", "t1", "--json"])).stdout) as { config: { activeIndex: number; downUntil: number } };
  expect(config.config.activeIndex).toBe(1);
  await harness.behavior.runSchedule("restore-primary");
  expect(updates(harness).slice(baseline).map(u => u.model)).toEqual(["model-b", "model-a"]);
  const after = JSON.parse((await cli(["status", "t1", "--json"])).stdout) as { config: { activeIndex: number } };
  expect(after.config.activeIndex).toBe(0);
});

it("rejects a chain with a model outside the thread's provider", async () => {
  const { cli } = await setup();
  const result = await cli(["set", "t1", JSON.stringify({ chain: [{ model: "foreign-model" }, { model: "model-b" }] })]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("not available in the codex catalog");
});

it("ignores failures of chats without a chain and when disabled", async () => {
  const { harness, cli } = await setup();
  await harness.behavior.emitThreadEvent("turn.failed", { ...failedTurn(), threadId: "other" });
  expect(edits(harness)).toHaveLength(0);
  await cli(["off", "t1"]);
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn());
  expect(edits(harness)).toHaveLength(0);
});

it("hands off to a successor thread on another provider and returns the result", async () => {
  const { harness, cli, stub } = await setup([a, { ...b, providerId: "claude-code" } as never, c]);
  stub("threads.spawn", async () => ({ id: "succ1" }));
  await harness.behavior.setSettings({ cooldownMinutes: 0 });
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn({ category: "quota-exhausted" as ErrorCategory }));
  const spawns = harness.inspection.sdk.callsTo("threads.spawn").map(x => x[0] as { providerId: string; parentThreadId: string; prompt: string });
  expect(spawns).toHaveLength(1);
  expect(spawns[0].providerId).toBe("claude-code");
  expect(spawns[0].parentThreadId).toBe("t1");
  expect(spawns[0].prompt).toContain("Question");
  expect(edits(harness)).toHaveLength(0);
  // successor still running: no return yet
  await harness.behavior.runSchedule("restore-primary");
  expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
  await harness.behavior.emitThreadEvent("thread.idle", { thread: { id: "succ1" } as never, lastAssistantText: "done on claude" });
  await harness.behavior.runSchedule("restore-primary");
  const sends = harness.inspection.sdk.callsTo("threads.send").map(x => x[0] as { threadId: string; model: string; input: { text: string }[] });
  expect(sends).toHaveLength(1);
  expect(sends[0].threadId).toBe("t1");
  expect(sends[0].model).toBe("model-a");
  expect(sends[0].input[0].text).toContain("done on claude");
  const log = (await cli(["log", "t1", "--json"])).stdout as string;
  expect(log).toContain("handoff");
  expect(log).toContain("return");
});

it("builds a default chain for threads without one (quota on acp-opencode)", async () => {
  const { harness, stub } = await setup();
  stub("threads.get", async ({ threadId }: { threadId: string }) => ({
    id: threadId, projectId: "project", environmentId: "env", providerId: "acp-opencode", status: "idle",
  }));
  stub("providers.models", async () => ({ models: [] }));
  stub("threads.events.list", async () => [{
    type: "client/turn/requested", seq: 7,
    data: { requestId: "creq_9", initiator: "user", input: [{ type: "text", text: "Q" }], execution: { model: "mimo/mimo-v2.6-pro" } },
  }]);
  await harness.behavior.emitThreadEvent("turn.failed", { ...failedTurn({ requestId: "creq_9" }), threadId: "fresh", errorInfo: null });
  const e = edits(harness);
  expect(e).toHaveLength(1);
  expect(e[0].model).toBe("deepseek/deepseek-v4-pro");
});

it("does not replay system notices or revive threads that were in error when armed", async () => {
  const { harness, stub, cli } = await setup();
  stub("threads.events.list", async () => [{
    type: "client/turn/requested", seq: 9,
    data: { requestId: "creq_s", initiator: "system", input: [{ type: "text", text: "[bb system] child failed" }], execution: { model: "model-a" } },
  }]);
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn({ requestId: "creq_s" }));
  expect(edits(harness)).toHaveLength(0);
  expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
  const status = JSON.parse((await cli(["status", "t1", "--json"])).stdout) as { config: { activeIndex: number } };
  expect(status.config.activeIndex).toBe(1);
});

it("classifies task complexity and parses model specs", () => {
  expect(determineComplexity({ reasoningLevel: "low" })).toBe("low");
  expect(determineComplexity({ reasoningLevel: "medium" })).toBe("medium");
  expect(determineComplexity({ reasoningLevel: "high" })).toBe("high");
  expect(determineComplexity({ reasoningLevel: "max" })).toBe("high");
  expect(determineComplexity({ model: "claude-haiku-5-5" })).toBe("low");
  expect(determineComplexity({ model: "claude-sonnet-5-5" })).toBe("medium");
  expect(determineComplexity({ model: "claude-opus-5-5" })).toBe("high");
  expect(determineComplexity({ model: "deepseek/deepseek-flash" })).toBe("low");
  expect(determineComplexity({ model: "muse-wonder-1.0" })).toBe("high");
  expect(determineComplexity({ model: "muse-ember-1.0" })).toBe("medium");

  expect(parseModelSpec("muse:muse-ember-1.0", "high")).toEqual({
    providerId: "muse",
    model: "muse-ember-1.0",
    reasoningLevel: "high",
  });
  expect(parseModelSpec("claude-sonnet-5-5", "default")).toEqual({
    providerId: undefined,
    model: "claude-sonnet-5-5",
    reasoningLevel: undefined,
  });
});

it("includes configured fallback model (muse-ember-1.0 high) in default chains", async () => {
  const { harness, stub, cli } = await setup();
  stub("threads.get", async ({ threadId }: { threadId: string }) => ({
    id: threadId, projectId: "project", environmentId: "env", providerId: "claude-code", status: "idle",
  }));
  stub("providers.models", async () => ({ models: [] }));
  stub("threads.events.list", async () => [{
    type: "client/turn/requested", seq: 11,
    data: { requestId: "creq_cc", initiator: "user", input: [{ type: "text", text: "Test CC" }], execution: { model: "claude-sonnet-5-5", reasoningLevel: "medium" } },
  }]);
  await harness.behavior.emitThreadEvent("turn.failed", { ...failedTurn({ requestId: "creq_cc" }), threadId: "cc_thread", errorInfo: null });
  const status = JSON.parse((await cli(["status", "cc_thread", "--json"])).stdout) as { config: { chain: { model: string; providerId?: string; reasoningLevel?: string }[] } };
  expect(status.config.chain).toEqual([
    { model: "claude-sonnet-5-5", reasoningLevel: "medium" },
    { model: "claude-haiku-5-5" },
    { providerId: "muse", model: "muse-ember-1.0", reasoningLevel: "high" },
  ]);
});

it("builds a cross-provider default chain for providers without builtin defaults (codex)", async () => {
  const { harness, stub, cli } = await setup();
  stub("threads.spawn", async () => ({ id: "succ1" }));
  stub("threads.events.list", async () => [{
    type: "client/turn/requested", seq: 11,
    data: { requestId: "creq_cd", initiator: "user", input: [{ type: "text", text: "Test CD" }], execution: { model: "gpt-6.1-sol", reasoningLevel: "medium" } },
  }]);
  await harness.behavior.emitThreadEvent("turn.failed", { ...failedTurn({ requestId: "creq_cd" }), threadId: "cd_thread", errorInfo: null });
  const status = JSON.parse((await cli(["status", "cd_thread", "--json"])).stdout) as { config: { chain: { model: string; providerId?: string; reasoningLevel?: string }[]; activeIndex: number } };
  expect(status.config.chain).toEqual([
    { model: "gpt-6.1-sol", reasoningLevel: "medium" },
    { providerId: "muse", model: "muse-ember-1.0", reasoningLevel: "high" },
  ]);
  const spawns = harness.inspection.sdk.callsTo("threads.spawn").map(x => x[0] as { providerId: string; model: string; parentThreadId: string });
  expect(spawns).toHaveLength(1);
  expect(spawns[0].providerId).toBe("muse");
  expect(spawns[0].model).toBe("muse-ember-1.0");
  expect(spawns[0].parentThreadId).toBe("cd_thread");
});

it("queues a wait-retry at the reset when the chain is exhausted", async () => {
  const { harness, cli } = await setup([a, b]);
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn());
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn());
  const retries = harness.inspection.sdk.callsTo("threads.retry").map(x => x[0] as { threadId: string; turnRequestId: string; sendAt: number; reason: string });
  expect(retries).toHaveLength(1);
  expect(retries[0].threadId).toBe("t1");
  expect(retries[0].turnRequestId).toBe("creq_1");
  expect(retries[0].sendAt).toBeGreaterThan(Date.now());
  expect(retries[0].reason).toContain("model-fallback: chain exhausted");
  expect(edits(harness)).toHaveLength(1);
  const log = (await cli(["log", "t1", "--json"])).stdout as string;
  expect(log).toContain("exhausted");
  expect(log).toContain("queued auto-retry");
});

it("does not queue wait-retries after the attempt cap", async () => {
  const { harness, cli } = await setup([a, b]);
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn());
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn({ attemptNumber: 6 }));
  expect(harness.inspection.sdk.callsTo("threads.retry")).toHaveLength(0);
  const log = (await cli(["log", "t1", "--json"])).stdout as string;
  expect(log).toContain("exhausted");
  expect(log).toContain("no wait-retry");
});

it("queues a wait-retry when a handoff is refused by the hourly limit", async () => {
  const { harness, stub } = await setup([a, { ...b, providerId: "claude-code" } as never]);
  stub("threads.spawn", async () => ({ id: "succ1" }));
  await harness.behavior.setSettings({ maxHandoffsPerHour: 0 });
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn({ category: "quota-exhausted" as ErrorCategory }));
  expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  const retries = harness.inspection.sdk.callsTo("threads.retry").map(x => x[0] as { reason: string });
  expect(retries).toHaveLength(1);
  expect(retries[0].reason).toContain("handoff limit 0/h reached");
});

it("preserves section and source on handoff and parents C' under live P'", async () => {
  const { harness, stub, cli } = await setup([a, { ...b, providerId: "claude-code" } as never, c]);
  // threads.get returns section + parent links
  stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (threadId === "t1") return { id: "t1", projectId: "project", environmentId: "env", providerId: "codex", status: "idle", title: "T1", sectionId: "sec_1", parentThreadId: "tp" };
    if (threadId === "t2") return { id: "t2", projectId: "project", environmentId: "env", providerId: "codex", status: "idle", title: "T2", sectionId: "sec_1", parentThreadId: "tp" };
    if (threadId === "tp") return { id: "tp", projectId: "project", environmentId: "env", providerId: "codex", status: "error", title: "TP", sectionId: "sec_1", parentThreadId: null };
    return { id: threadId, projectId: "project", environmentId: "env", providerId: "codex", status: "idle" };
  });
  stub("threads.spawn", async () => ({ id: "succP" }));
  stub("threads.events.list", async () => [{
    type: "client/turn/requested", seq: 5,
    data: { requestId: "creq_1", initiator: "user", input: [{ type: "text", text: "Question", mentions: [] }], execution: { model: "model-a", reasoningLevel: "medium", serviceTier: "default", permissionMode: "accept-edits" } },
  }]);
  // parent tp handoff -> child t1 chain set for tp via cli would need models stub; instead directly: set chain for t1 and tp
  await cli(["set", "tp", JSON.stringify({ enabled: true, chain: [a, { ...b, providerId: "claude-code" } as never] })]);
  await cli(["set", "t1", JSON.stringify({ enabled: true, chain: [a, { ...b, providerId: "claude-code" } as never] })]);
  await harness.behavior.emitThreadEvent("turn.failed", { ...failedTurn(), threadId: "tp" });
  // now tp has handoff succP; fail child t1 -> successor must parent under succP
  stub("threads.spawn", async () => ({ id: "succC" }));
  await harness.behavior.emitThreadEvent("turn.failed", { ...failedTurn(), threadId: "t1" });
  const spawns = harness.inspection.sdk.callsTo("threads.spawn").map(x => x[0] as { parentThreadId: string; sectionId: string | null; sourceThreadId?: string; originKind?: string; prompt: string });
  expect(spawns).toHaveLength(2);
  expect(spawns[1].parentThreadId).toBe("succP");
  expect(spawns[1].sectionId).toBe("sec_1");
  expect(spawns[1].sourceThreadId).toBeUndefined();
  expect(spawns[1].originKind).toBeUndefined();
  expect(spawns[1].prompt).toContain("succP");
  expect(spawns[1].prompt).toContain("sec_1");
});

it("re-parents successor children back to origin on restore and archives the leaf", async () => {
  const { harness, stub, cli } = await setup([a, { ...b, providerId: "claude-code" } as never]);
  stub("threads.get", async ({ threadId }: { threadId: string }) => ({
    id: threadId, projectId: "project", environmentId: "env", providerId: "codex", status: "idle",
  }));
  stub("threads.spawn", async () => ({ id: "succ1" }));
  stub("threads.list", async ({ parentThreadId }: { parentThreadId: string }) => parentThreadId === "succ1" ? { threads: [{ id: "kid1" }] } : { threads: [] });
  await harness.behavior.setSettings({ cooldownMinutes: 0 });
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn({ category: "quota-exhausted" as ErrorCategory }));
  await harness.behavior.emitThreadEvent("thread.idle", { thread: { id: "succ1" } as never, lastAssistantText: "done" });
  await harness.behavior.runSchedule("restore-primary");
  const updates = harness.inspection.sdk.callsTo("threads.update").map(x => x[0] as { threadId: string; parentThreadId?: string });
  expect(updates.some(u => u.threadId === "kid1" && u.parentThreadId === "t1")).toBe(true);
  const log = (await cli(["log", "t1", "--json"])).stdout as string;
  expect(log).toContain("reparent");
});

it("detects disguised quota error emitted on thread.idle (e.g. Antigravity ACP) and hands off cleanly", async () => {
  const { harness, stub } = await setup([a, { model: "muse-ember-1.0", providerId: "muse", reasoningLevel: "high" } as never]);
  stub("threads.get", async ({ threadId }: { threadId: string }) => ({
    id: threadId, projectId: "project", environmentId: "env", providerId: "acp-antigravity", status: "idle",
  }));
  stub("threads.spawn", async () => ({ id: "succ_ag" }));
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: { id: "t1" } as never,
    lastAssistantText: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 93h24m36s.\n",
  });
  await new Promise(r => setTimeout(r, 20));
  const spawns = harness.inspection.sdk.callsTo("threads.spawn").map(x => x[0] as { providerId: string; model: string; prompt: string });
  expect(spawns).toHaveLength(1);
  expect(spawns[0].providerId).toBe("muse");
  expect(spawns[0].model).toBe("muse-ember-1.0");
  expect(spawns[0].prompt).toContain("Question");
});

it("skips cross-provider fallback targets that already failed in ancestor lineage", async () => {
  const { harness, stub, cli } = await setup();
  stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (threadId === "t1") return { id: "t1", projectId: "project", environmentId: "env", providerId: "claude-code", status: "error", parentThreadId: "anc_codex" };
    if (threadId === "anc_codex") return { id: "anc_codex", projectId: "project", environmentId: "env", providerId: "codex", status: "error", parentThreadId: null };
    return { id: threadId, projectId: "project", environmentId: "env", providerId: "codex", status: "idle" };
  });
  await cli(["set", "t1", JSON.stringify({ enabled: true, chain: [a, { ...b, providerId: "codex" }, { ...c, providerId: "muse" }] })]);
  stub("threads.spawn", async () => ({ id: "succ_muse" }));
  await harness.behavior.emitThreadEvent("turn.failed", failedTurn({ category: "rate-limit" }));
  const spawns = harness.inspection.sdk.callsTo("threads.spawn").map(x => x[0] as { providerId: string; model: string });
  expect(spawns).toHaveLength(1);
  expect(spawns[0].providerId).toBe("muse");
  expect(spawns[0].model).toBe("model-c");
});

it("stops stalled acp-opencode thread and restarts on same model first, then falls back after repeated stalls", async () => {
  const { harness, stub, cli } = await setup([a, b]);
  let status = "active";
  stub("threads.list", async () => [
    { id: "t1", providerId: "acp-opencode", status, hasPendingInteraction: false, activity: null },
  ]);
  stub("threads.get", async ({ threadId }: { threadId: string }) => ({
    id: threadId, projectId: "project", environmentId: "env", providerId: "acp-opencode", status,
  }));
  stub("threads.stop", async () => { status = "idle"; return { ok: true }; });
  stub("threads.editMessage", async () => { throw new Error("HTTP 409: Editing messages is not supported for acp-opencode"); });
  const staleAt = Date.now() - 6 * 60_000;
  stub("threads.events.list", async ({ types }: { types?: string[] }) => {
    if (types?.includes("client/turn/requested")) {
      return [{
        type: "client/turn/requested",
        sequence: 5,
        createdAt: staleAt,
        data: {
          requestId: "creq_stall_1",
          initiator: "user",
          input: [{ type: "text", text: "Fix the bug", mentions: [] }],
          execution: { model: "model-a", reasoningLevel: "medium" },
        },
      }];
    }
    return [{ type: "item/reasoning/textDelta", sequence: 6, createdAt: staleAt }];
  });

  // 1st and 2nd stall: restart on same model (model-a)
  await harness.behavior.runSchedule("detect-stalls");
  status = "active";
  await harness.behavior.runSchedule("detect-stalls");
  // 3rd stall: switch to fallback (model-b)
  status = "active";
  await harness.behavior.runSchedule("detect-stalls");

  expect(harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(3);
  const sends = harness.inspection.sdk.callsTo("threads.send").map(x => x[0] as { model: string; input: { text: string }[] });
  expect(sends.map(s => s.model)).toEqual(["model-a", "model-a", "model-b"]);
  expect(sends[0].input[0].text).toBe("Fix the bug");
  const log = (await cli(["log", "t1", "--json"])).stdout as string;
  expect(log).toContain("restarted on same model model-a");
});

it("uses continuation prompt when acp-opencode thread stalls on commandExecution after prior progress", async () => {
  const { harness, stub } = await setup([a, b]);
  let status = "active";
  stub("threads.list", async () => [
    { id: "t1", providerId: "acp-opencode", status, hasPendingInteraction: false, activity: null },
  ]);
  stub("threads.get", async ({ threadId }: { threadId: string }) => ({
    id: threadId, projectId: "project", environmentId: "env", providerId: "acp-opencode", status,
  }));
  stub("threads.stop", async () => { status = "idle"; return { ok: true }; });
  const staleAt = Date.now() - 16 * 60_000;
  stub("threads.events.list", async ({ types }: { types?: string[] }) => {
    if (types?.includes("client/turn/requested")) {
      return [{
        type: "client/turn/requested",
        sequence: 5,
        createdAt: staleAt,
        data: {
          requestId: "creq_stall_2",
          initiator: "user",
          input: [{ type: "text", text: "Original task", mentions: [] }],
          execution: { model: "model-a", reasoningLevel: "medium" },
        },
      }];
    }
    return [
      { type: "item/started", itemKind: "commandExecution", itemId: "cmd_2", sequence: 8, createdAt: staleAt },
      { type: "item/completed", itemKind: "commandExecution", itemId: "cmd_1", sequence: 7, createdAt: staleAt - 10_000 },
    ];
  });

  await harness.behavior.runSchedule("detect-stalls");
  expect(harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(1);
  const sends = harness.inspection.sdk.callsTo("threads.send").map(x => x[0] as { model: string; input: { text: string }[] });
  expect(sends).toHaveLength(1);
  expect(sends[0].model).toBe("model-a");
  expect(sends[0].input[0].text).toContain("Предыдущий шаг завис");
});

it("ignores threads within command timeout, with pending interaction, or on non-monitored providers", async () => {
  const { harness, stub } = await setup([a, b]);
  const eightMinAgo = Date.now() - 8 * 60_000;
  const twentyMinAgo = Date.now() - 20 * 60_000;
  stub("threads.list", async () => [
    { id: "t_cmd_ok", providerId: "acp-opencode", status: "active", hasPendingInteraction: false, activity: null },
    { id: "t_interact", providerId: "acp-opencode", status: "active", hasPendingInteraction: true, activity: null },
    { id: "t_claude", providerId: "claude-code", status: "active", hasPendingInteraction: false, activity: null },
  ]);
  stub("threads.events.list", async ({ threadId }: { threadId: string }) => {
    if (threadId === "t_cmd_ok") {
      return [{ type: "item/started", itemKind: "commandExecution", itemId: "cmd_1", sequence: 2, createdAt: eightMinAgo }];
    }
    return [{ type: "item/reasoning/textDelta", sequence: 2, createdAt: twentyMinAgo }];
  });

  await harness.behavior.runSchedule("detect-stalls");
  expect(harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
});
