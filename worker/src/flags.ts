export const MODULES = ["transfers", "promo", "tasks", "reports", "signup", "shop", "market"] as const;
export type ModuleName = (typeof MODULES)[number];
export type FlagName = ModuleName | "readonly";

export interface FlagStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSec?: number): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<Array<{ key: string; value: string }>>;
}

export interface WizardState {
  kind: "send" | "report" | "report_answer" | "task" | "task_apply" | "task_review" | "task_done" | "market_new" | "market_delivery" | "market_dispute" | "market_reject" | "market_done" | "search" | "promo" | "lot_message" | "me_name" | "delme";
  step: number;
  data: Record<string, string>;
}

/** Wizard state is raw JSON, separate from the packed boolean FlagStore format. */
export interface WizardStore {
  get(chatId: number): Promise<WizardState | null>;
  put(chatId: number, state: WizardState, ttlSec?: number): Promise<void>;
  delete(chatId: number): Promise<void>;
}

export function kvWizardStore(kv: KVNamespace): WizardStore {
  const key = (chatId: number) => `wiz:${chatId}`;
  return {
    async get(chatId) {
      const raw = await kv.get(key(chatId));
      if (raw === null) return null;
      try {
        const state = JSON.parse(raw) as WizardState;
        if (!state || typeof state.kind !== "string" || !Number.isInteger(state.step) || !state.data || typeof state.data !== "object") return null;
        return state;
      } catch { return null; }
    },
    async put(chatId, state, ttlSec = 900) {
      await kv.put(key(chatId), JSON.stringify(state), { expirationTtl: ttlSec });
    },
    async delete(chatId) { await kv.delete(key(chatId)); },
  };
}

/**
 * Мастер состояний в D1: KV в итоге-согласованный (кэш до 60 с, включая отрицательные
 * ответы), из-за чего быстрый клик читал устаревший/пустой step и мастер «терялся».
 * D1 даёт согласованность за миллисекунды. Используем обычный db.prepare (без
 * withSession) — тот же путь, что d1Sql для register/createCode, который в проде
 * работает; withSession("first-primary") запись в проде не сохранял.
 * Срок хранения — в колонке expires_at (unix-секунды).
 */
export function d1WizardStore(db: D1Database, now: () => number = () => Math.floor(Date.now() / 1000)): WizardStore {
  return {
    async get(chatId) {
      const row = await db.prepare("SELECT state, expires_at FROM wizard_states WHERE chat_id = ?").bind(chatId).first<{ state: string; expires_at: number }>();
      if (!row) return null;
      if (row.expires_at <= now()) {
        await db.prepare("DELETE FROM wizard_states WHERE chat_id = ?").bind(chatId).run();
        return null;
      }
      try {
        const state = JSON.parse(row.state) as WizardState;
        if (!state || typeof state.kind !== "string" || !Number.isInteger(state.step) || !state.data || typeof state.data !== "object") return null;
        return state;
      } catch { return null; }
    },
    async put(chatId, state, ttlSec = 900) {
      await db
        .prepare("INSERT INTO wizard_states (chat_id, state, expires_at) VALUES (?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET state = excluded.state, expires_at = excluded.expires_at")
        .bind(chatId, JSON.stringify(state), now() + ttlSec)
        .run();
    },
    async delete(chatId) {
      await db.prepare("DELETE FROM wizard_states WHERE chat_id = ?").bind(chatId).run();
    },
  };
}

export function memWizardStore(): WizardStore {
  const values = new Map<number, WizardState>();
  return {
    async get(chatId) { return values.get(chatId) ?? null; },
    async put(chatId, state) { values.set(chatId, structuredClone(state)); },
    async delete(chatId) { values.delete(chatId); },
  };
}

/**
 * Комбинированное хранилище мастеров: D1 как основной источник (сильная
 * согласованность), KV как страховка. Запись идёт в оба (ошибка одного не роняет
 * другое), чтение — сначала D1, при пустом результате — KV. Закрывает сценарий,
 * когда D1-запись по какой-то причине не долетает, а KV (в проде работает — на нём
 * флаги модулей) подхватывает состояние.
 */
export function dualWizardStore(db: D1Database, kv: KVNamespace, now: () => number = () => Math.floor(Date.now() / 1000)): WizardStore {
  const d1 = d1WizardStore(db, now);
  const kvs = kvWizardStore(kv);
  return {
    async get(chatId) {
      const fromD1 = await d1.get(chatId);
      if (fromD1) return fromD1;
      return kvs.get(chatId);
    },
    async put(chatId, state, ttlSec = 900) {
      // Оба хранилища независимо; ошибка одного не должна ронять мастера.
      await Promise.allSettled([d1.put(chatId, state, ttlSec), kvs.put(chatId, state, ttlSec)]);
    },
    async delete(chatId) {
      await Promise.allSettled([d1.delete(chatId), kvs.delete(chatId)]);
    },
  };
}

export function kvFlagStore(kv: KVNamespace, now: () => number = () => Date.now() / 1000): FlagStore {
  // Логический срок храним в самом значении (формат "2|<unix-срок>|<значение>"),
  // а физический TTL задаём через expirationTtl, чтобы ключи не жили в KV вечно.
  const pack = (value: string, ttlSec?: number) => packFlag(value, ttlSec, now());
  const unpack = (raw: string): string | null => unpackFlag(raw, now());
  return {
    async get(key) {
      const raw = await kv.get(key);
      if (raw === null) return null;
      return unpack(raw);
    },
    async put(key, value, ttlSec) {
      if (ttlSec) await kv.put(key, pack(value, ttlSec), { expirationTtl: Math.max(60, ttlSec) });
      else await kv.put(key, pack(value, ttlSec));
    },
    async delete(key) {
      await kv.delete(key);
    },
    async list(prefix) {
      const out: Array<{ key: string; value: string }> = [];
      let cursor: string | undefined;
      for (;;) {
        const r = await kv.list({ prefix, cursor });
        const entries = await Promise.all(r.keys.map(async (k) => {
          const raw = await kv.get(k.name);
          const v = raw === null ? null : unpack(raw);
          return v === null ? null : { key: k.name, value: v };
        }));
        for (const e of entries) if (e !== null) out.push(e);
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

/**
 * Значение флага в KV: "2|<unix-срок>|<значение>" для ключа с TTL (версия 2 —
 * значение сохраняется, в отличие от legacy-версии 1), "0|<значение>" для постоянного.
 */
export function packFlag(value: string, ttlSec: number | undefined, nowSec: number): string {
  return ttlSec ? `2|${nowSec + ttlSec}|${value}` : `0|${value}`;
}

/**
 * null — флаг выключен или истёк.
 * Поддерживаемые форматы:
 * - "2|<exp>|<значение>" — текущий, значение может содержать "|";
 * - "1|<exp>" — legacy (значение всегда "1");
 * - "0|<значение>" — постоянный ключ;
 * - строка без "|" — legacy, возвращается как есть.
 */
export function unpackFlag(raw: string, nowSec: number): string | null {
  const i = raw.indexOf("|");
  if (i < 0) return raw;
  const kind = raw.slice(0, i);
  const body = raw.slice(i + 1);
  if (kind === "1") return nowSec < Number(body) ? "1" : null;
  if (kind === "2") {
    const j = body.indexOf("|");
    if (j < 0) return null; // битый формат: нет значения
    return nowSec < Number(body.slice(0, j)) ? body.slice(j + 1) : null;
  }
  return body;
}

/**
 * Срок жизни упакованного значения (unix-секунды) для чистки кроном.
 * Поддерживает формат v2 "2|<срок>|<значение>" и legacy "1|<срок>".
 * null — ключ постоянный (0|...) или без упаковки, чистить нечего.
 */
export function flagExpirySec(raw: string): number | null {
  const i = raw.indexOf("|");
  if (i < 0) return null;
  const kind = raw.slice(0, i);
  const body = raw.slice(i + 1);
  if (kind === "1") return Number(body) || null;
  if (kind === "2") {
    const j = body.indexOf("|");
    if (j < 0) return null;
    return Number(body.slice(0, j)) || null;
  }
  return null;
}

/** readonly выключает все модули сразу; отдельный флаг модуля выключает только его. */
export async function isModuleOn(store: FlagStore, name: ModuleName): Promise<boolean> {
  const [readonly, module] = await Promise.all([store.get(flagKey("readonly")), store.get(flagKey(name))]);
  if (readonly === "1") return false;
  return module !== "1";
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
  const values = await Promise.all(names.map((n) => store.get(flagKey(n))));
  const out = {} as Record<FlagName, boolean>;
  names.forEach((n, i) => { out[n] = values[i] === "1"; });
  return out;
}
