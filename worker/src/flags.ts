export const MODULES = ["transfers", "promo", "tasks", "reports", "signup", "shop", "market"] as const;
export type ModuleName = (typeof MODULES)[number];
export type FlagName = ModuleName | "readonly";

export interface FlagStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSec?: number): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<Array<{ key: string; value: string }>>;
}

export function kvFlagStore(kv: KVNamespace): FlagStore {
  // KV не поддерживает TTL записи, поэтому срок храним в значении: "1|<unix-срок>".
  const pack = (value: string, ttlSec?: number) => (ttlSec ? `1|${Date.now() / 1000 + ttlSec}` : `0|${value === "1" ? "1" : value}`);
  const unpack = (raw: string): string | null => {
    const i = raw.indexOf("|");
    if (i < 0) return raw;
    const flag = raw.slice(0, i);
    const body = raw.slice(i + 1);
    if (flag === "1") {
      const until = Number(body);
      return Date.now() / 1000 < until ? "1" : null;
    }
    return body;
  };
  return {
    async get(key) {
      const raw = await kv.get(key);
      if (raw === null) return null;
      return unpack(raw);
    },
    async put(key, value, ttlSec) {
      await kv.put(key, pack(value, ttlSec));
    },
    async delete(key) {
      await kv.delete(key);
    },
    async list(prefix) {
      const out: Array<{ key: string; value: string }> = [];
      let cursor: string | undefined;
      for (;;) {
        const r = await kv.list({ prefix, cursor });
        for (const k of r.keys) {
          const raw = await kv.get(k.name);
          const v = raw === null ? null : unpack(raw);
          if (v !== null) out.push({ key: k.name, value: v });
        }
        if (!r.list_complete) cursor = r.cursor;
        else break;
      }
      return out;
    },
  };
}

export function memFlagStore(): FlagStore {
  const m = new Map<string, string>();
  return {
    async get(key) {
      return m.has(key) ? (m.get(key) as string) : null;
    },
    async put(key, value) {
      m.set(key, value);
    },
    async delete(key) {
      m.delete(key);
    },
    async list(prefix) {
      return [...m.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value }));
    },
  };
}

const flagKey = (name: FlagName) => `flag:${name}`;

/** readonly выключает все модули сразу; отдельный флаг модуля выключает только его. */
export async function isModuleOn(store: FlagStore, name: ModuleName): Promise<boolean> {
  if ((await store.get(flagKey("readonly"))) === "1") return false;
  return (await store.get(flagKey(name))) !== "1";
}

export async function isReadonly(store: FlagStore): Promise<boolean> {
  return (await store.get(flagKey("readonly"))) === "1";
}

export async function setFlag(store: FlagStore, name: FlagName, on: boolean, timeoutMinutes: number): Promise<void> {
  if (on) await store.put(flagKey(name), "1", Math.max(60, timeoutMinutes * 60));
  else await store.delete(flagKey(name));
}

export async function allFlags(store: FlagStore): Promise<Record<FlagName, boolean>> {
  const names: FlagName[] = ["readonly", ...MODULES];
  const out = {} as Record<FlagName, boolean>;
  for (const n of names) out[n] = (await store.get(flagKey(n))) === "1";
  return out;
}
