import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { chainEntrySchema, threadConfigSchema, switchSchema, type ChainEntry, type SwitchRecord, type ThreadConfig } from "./config";
import { z } from "zod";

const CONFIG_PREFIX = "config:";
const SWITCH_PREFIX = "switch:";
const MAX_SWITCH_ROWS = 500;

export type Store = ReturnType<typeof createStore>;

export function createStore(bb: BbPluginApi) {
  const defaultsSchema = z.record(z.string(), z.array(chainEntrySchema).min(1).max(6));
  return {
    async defaults(): Promise<Record<string, ChainEntry[]> | null> {
      const raw = await bb.storage.kv.get<unknown>("defaults");
      return raw ? defaultsSchema.parse(raw) : null;
    },
    async saveDefaults(value: Record<string, ChainEntry[]> | null): Promise<void> {
      if (value) await bb.storage.kv.set("defaults", defaultsSchema.parse(value));
      else await bb.storage.kv.delete("defaults");
    },
    async config(threadId: string): Promise<ThreadConfig | null> {
      const raw = await bb.storage.kv.get<unknown>(CONFIG_PREFIX + threadId);
      return raw ? threadConfigSchema.parse(raw) : null;
    },
    async saveConfig(threadId: string, config: ThreadConfig): Promise<void> {
      await bb.storage.kv.set(CONFIG_PREFIX + threadId, config);
    },
    async clearConfig(threadId: string): Promise<void> {
      await bb.storage.kv.delete(CONFIG_PREFIX + threadId);
    },
    async listConfigs(): Promise<{ threadId: string; config: ThreadConfig }[]> {
      const keys = await bb.storage.kv.list(CONFIG_PREFIX);
      const out: { threadId: string; config: ThreadConfig }[] = [];
      for (const key of keys) {
        const raw = await bb.storage.kv.get<unknown>(key);
        if (raw) out.push({ threadId: key.slice(CONFIG_PREFIX.length), config: threadConfigSchema.parse(raw) });
      }
      return out;
    },
    async record(entry: SwitchRecord): Promise<void> {
      const row = switchSchema.parse(entry);
      await bb.storage.kv.set(SWITCH_PREFIX + `${row.at}-${row.threadId}-${row.kind}`, row);
      const keys = await bb.storage.kv.list(SWITCH_PREFIX);
      for (const key of keys.sort().slice(0, Math.max(0, keys.length - MAX_SWITCH_ROWS))) await bb.storage.kv.delete(key);
    },
    async listSwitches(threadId?: string, limit = 20): Promise<SwitchRecord[]> {
      const keys = (await bb.storage.kv.list(SWITCH_PREFIX)).sort().reverse();
      const out: SwitchRecord[] = [];
      for (const key of keys) {
        const raw = await bb.storage.kv.get<unknown>(key);
        if (!raw) continue;
        const row = switchSchema.parse(raw);
        if (threadId && row.threadId !== threadId) continue;
        out.push(row);
        if (out.length >= limit) break;
      }
      return out;
    },
  };
}
