import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export const chainEntrySchema = z.object({
  /** Omitted = the thread's own provider. A different provider means a handoff to a successor thread. */
  providerId: z.string().trim().min(1).max(80).optional(),
  model: z.string().trim().min(1).max(250),
  reasoningLevel: z.string().trim().min(1).max(40).optional(),
  serviceTier: z.string().trim().min(1).max(40).optional(),
});
export type ChainEntry = z.infer<typeof chainEntrySchema>;

export const threadConfigSchema = z.object({
  enabled: z.boolean().default(true),
  chain: z.array(chainEntrySchema).min(2).max(6),
  activeIndex: z.number().int().min(0).default(0),
  downUntil: z.number().nullable().default(null),
  updatedAt: z.number(),
  /** Per-thread override of the primary cooldown (minutes). */
  cooldownMinutes: z.number().min(0).max(1440).optional(),
  /** Thread was already in `error` when the chain was armed: never replay agent/system turns on it. */
  deadAtSet: z.boolean().optional(),
  /** True when the chain came from the global default chains, not from `bb fallback set`. */
  fromDefaults: z.boolean().optional(),
  /** Cross-provider continuation running (or finished) in a successor thread. */
  handoff: z.object({
    threadId: z.string(),
    providerId: z.string(),
    model: z.string(),
    at: z.number(),
    state: z.enum(["running", "done", "failed"]),
    output: z.string().nullable().default(null),
    request: z.string().nullable().default(null),
    sectionId: z.string().nullable().default(null),
    sourceThreadId: z.string().nullable().default(null),
    parentThreadId: z.string().nullable().default(null),
  }).nullable().optional(),
});
export type ThreadConfig = z.infer<typeof threadConfigSchema>;

export const switchSchema = z.object({
  at: z.number(),
  threadId: z.string(),
  fromModel: z.string(),
  toModel: z.string(),
  category: z.string().nullable(),
  requestId: z.string(),
  kind: z.enum(["switch", "restore", "exhausted", "skip", "handoff", "return", "reparent", "stall"]),
  detail: z.string().nullable(),
});
export type SwitchRecord = z.infer<typeof switchSchema>;

export const DEFAULT_SWITCHABLE_CATEGORIES = [
  "rate-limit",
  "overloaded",
  "budget-exceeded",
  "connection-failed",
  "stream-disconnected",
  "internal",
  "unknown",
  "quota-exhausted",
  "stall-timeout",
].join(",");

/**
 * Built-in default fallbacks, appended after the thread's own model. Entries
 * with a `providerId` of another provider continue in a successor thread.
 * Override with `bb fallback defaults set`.
 */
export const BUILTIN_DEFAULT_CHAINS: Record<string, ChainEntry[]> = {
  "muse": [
    { model: "muse-spark-1.3", reasoningLevel: "high" },
    { providerId: "claude-code", model: "claude-sonnet-5-5" },
  ],
  "claude-code": [
    { model: "claude-sonnet-5-5" },
    { model: "claude-haiku-5-5" },
    { providerId: "muse", model: "muse-ember-1.0", reasoningLevel: "high" },
  ],
  "acp-opencode": [
    { model: "deepseek/deepseek-v4-pro" },
    { model: "deepseek/deepseek-flash" },
    { providerId: "muse", model: "muse-ember-1.0", reasoningLevel: "high" },
  ],
};

export type TaskComplexity = "low" | "medium" | "high";

export function determineComplexity(
  execution?: { model?: string | null; reasoningLevel?: string | null } | null,
): TaskComplexity {
  const level = execution?.reasoningLevel?.toLowerCase();
  if (level === "low") return "low";
  if (level === "medium") return "medium";
  if (level === "high" || level === "xhigh" || level === "max" || level === "ultra") return "high";
  const model = execution?.model?.toLowerCase() ?? "";
  if (/haiku|flash|spark|mini|nano|lite|small/.test(model)) return "low";
  if (/opus|wonder|luna|pro|gpt-6|max/.test(model)) return "high";
  return "medium";
}

export function parseModelSpec(spec: string, defaultReasoning?: string | null): ChainEntry {
  const trimmed = spec.trim();
  const colonIdx = trimmed.indexOf(":");
  let providerId: string | undefined;
  let model = trimmed;
  if (colonIdx > 0) {
    providerId = trimmed.slice(0, colonIdx);
    model = trimmed.slice(colonIdx + 1);
  }
  const reasoningLevel =
    defaultReasoning && defaultReasoning !== "default" ? defaultReasoning : undefined;
  return { providerId, model, reasoningLevel };
}

export const REASONING_OPTIONS = ["default", "low", "medium", "high", "xhigh", "max", "ultra"];
export const REASONING_LABELS: Record<string, string> = {
  default: "Default (model standard)",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

export function loadModelCatalogOptions(): { options: string[]; optionLabels: Record<string, string> } {
  const candidatePaths = [
    process.env.BB_DATA_DIR ? path.join(process.env.BB_DATA_DIR, "bb.db") : null,
    "/root/.bb-machines/monsieurdennis.getbb.app/bb.db",
    path.join(process.env.HOME || "/root", ".bb-machines", "monsieurdennis.getbb.app", "bb.db"),
  ].filter((p): p is string => Boolean(p));

  const options: string[] = [];
  const optionLabels: Record<string, string> = {};

  const priorityModels: { key: string; label: string }[] = [
    { key: "muse:muse-ember-1.0", label: "[muse] Muse Ember 1.0" },
    { key: "muse:muse-wonder-1.0", label: "[muse] Muse Wonder 1.0" },
    { key: "muse:muse-spark-1.3", label: "[muse] Muse Spark 1.3" },
    { key: "muse:muse-spark-1.2", label: "[muse] Muse Spark 1.2" },
    { key: "claude-code:claude-sonnet-5-5", label: "[claude-code] Claude Sonnet 5.5" },
    { key: "claude-code:claude-haiku-5-5", label: "[claude-code] Claude Haiku 5.5" },
    { key: "codex:gpt-6.1-sol", label: "[codex] GPT-6.1 Sol" },
    { key: "codex:gpt-5.6-sol", label: "[codex] GPT-5.6 Sol" },
    { key: "acp-opencode:deepseek/deepseek-v4-pro", label: "[acp-opencode] DeepSeek V4 Pro" },
    { key: "acp-opencode:deepseek/deepseek-flash", label: "[acp-opencode] DeepSeek Flash" },
  ];

  for (const pm of priorityModels) {
    options.push(pm.key);
    optionLabels[pm.key] = pm.label;
  }

  let dbPath: string | null = null;
  for (const p of candidatePaths) {
    if (fs.existsSync(p)) {
      dbPath = p;
      break;
    }
  }

  if (dbPath) {
    try {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      const rows = db.prepare("SELECT provider_id, models_json FROM provider_model_catalogs").all() as {
        provider_id: string;
        models_json: string;
      }[];
      for (const row of rows) {
        try {
          const list = JSON.parse(row.models_json) as {
            id?: string;
            model?: string;
            displayName?: string;
            name?: string;
          }[];
          for (const m of list) {
            const id = m.id || m.model;
            if (!id) continue;
            const key = `${row.provider_id}:${id}`;
            if (!optionLabels[key]) {
              options.push(key);
              const name = m.displayName || m.name || id;
              optionLabels[key] = `[${row.provider_id}] ${name}`;
            }
          }
        } catch {
          // ignore invalid row JSON
        }
      }
    } catch {
      // ignore DB read errors and keep priority models
    }
  }

  return { options, optionLabels };
}

export function defineSettings(bb: BbPluginApi) {
  const catalog = loadModelCatalogOptions();

  return bb.settings.define({
    enabled: {
      type: "boolean",
      label: "Enabled",
      description: "Master switch. Off leaves every failed turn exactly as core left it.",
      default: true,
    },
    switchableCategories: {
      type: "string",
      label: "Switchable error categories",
      description:
        "Comma-separated ProviderErrorInfo categories that count as technical " +
        "failures worth a fallback. Content errors (bad-request, policy, " +
        "context-window-exceeded) are left alone by default.",
      default: DEFAULT_SWITCHABLE_CATEGORIES,
    },
    autoDefaults: {
      type: "boolean",
      label: "Default chains for new threads",
      description:
        "When a thread without its own chain hits a technical failure, build one from the default " +
        "chain of its provider (see `bb fallback defaults`). Per-thread `bb fallback off` or `set` overrides it.",
      default: true,
    },
    fallbackModelLow: {
      type: "select",
      label: "Fallback model — Low complexity",
      description: "Fallback model for low-complexity / fast tasks (e.g. haiku, flash, spark, low reasoning).",
      options: catalog.options,
      experimental_optionLabels: catalog.optionLabels,
      default: "muse:muse-ember-1.0",
    },
    fallbackReasoningLow: {
      type: "select",
      label: "Fallback reasoning effort — Low complexity",
      description: "Reasoning effort to apply when falling back on low-complexity tasks.",
      options: REASONING_OPTIONS,
      experimental_optionLabels: REASONING_LABELS,
      default: "high",
    },
    fallbackModelMedium: {
      type: "select",
      label: "Fallback model — Medium complexity",
      description: "Fallback model for standard / medium-complexity tasks (e.g. sonnet, terra, medium reasoning).",
      options: catalog.options,
      experimental_optionLabels: catalog.optionLabels,
      default: "muse:muse-ember-1.0",
    },
    fallbackReasoningMedium: {
      type: "select",
      label: "Fallback reasoning effort — Medium complexity",
      description: "Reasoning effort to apply when falling back on medium-complexity tasks.",
      options: REASONING_OPTIONS,
      experimental_optionLabels: REASONING_LABELS,
      default: "high",
    },
    fallbackModelHigh: {
      type: "select",
      label: "Fallback model — High complexity",
      description: "Fallback model for high-complexity / heavy tasks (e.g. opus, wonder, high/max reasoning).",
      options: catalog.options,
      experimental_optionLabels: catalog.optionLabels,
      default: "muse:muse-ember-1.0",
    },
    fallbackReasoningHigh: {
      type: "select",
      label: "Fallback reasoning effort — High complexity",
      description: "Reasoning effort to apply when falling back on high-complexity tasks.",
      options: REASONING_OPTIONS,
      experimental_optionLabels: REASONING_LABELS,
      default: "high",
    },
    maxHandoffsPerHour: {
      type: "number",
      label: "Max cross-provider handoffs per thread per hour",
      description: "Loop guard for successor threads.",
      experimental_schema: z.number().min(0).max(50),
      default: 3,
    },
    cooldownMinutes: {
      type: "number",
      label: "Primary cooldown (minutes)",
      description:
        "How long the primary model is considered unavailable after a technical " +
        "failure, when the provider reports no rate-limit reset. After the " +
        "cooldown the chat returns to the primary model.",
      experimental_schema: z.number().min(0).max(1440),
      default: 10,
    },
    stallDetectionEnabled: {
      type: "boolean",
      label: "Detect stalled active turns",
      description:
        "Stop and recover active threads that stop producing events (for example, opencode sleeping in an internal retry loop or a hung stream).",
      default: true,
    },
    stallProviders: {
      type: "string",
      label: "Stall-monitored providers",
      description: "Comma-separated provider IDs to monitor for stalled active turns, or * for all.",
      default: "acp-opencode",
    },
    stallTimeoutMinutes: {
      type: "number",
      label: "Stall timeout — thinking / waiting (minutes)",
      description: "Minutes with no new thread events while waiting on the model before stopping and falling back.",
      experimental_schema: z.number().min(1).max(120),
      default: 5,
    },
    stallCommandTimeoutMinutes: {
      type: "number",
      label: "Stall timeout — running command (minutes)",
      description: "Minutes with no new thread events while a command tool call is running before stopping and falling back.",
      experimental_schema: z.number().min(2).max(240),
      default: 15,
    },
    stallRetrySameModelAttempts: {
      type: "number",
      label: "Same-model restarts before fallback",
      description:
        "How many times to stop and restart a stalled turn on the same model before switching to a fallback model.",
      experimental_schema: z.number().min(0).max(10),
      default: 2,
    },
  });
}

export function parseCategories(text: string): Set<string> {
  return new Set(
    text
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0),
  );
}
