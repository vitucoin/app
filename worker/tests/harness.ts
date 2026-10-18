import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Sql, SqlResult, Stmt } from "../src/types";

/**
 * Тестовая база — настоящий SQLite (node:sqlite), тот же движок, что и D1.
 * Триггеры и транзакции проверяются по-настоящему, а не фейком.
 * batch эмулирует атомарность D1: всё или ничего.
 */
export function makeSql(): Sql {
  const db = new DatabaseSync(":memory:");
  const migrationDir = fileURLToPath(new URL("../migrations/", import.meta.url).toString());
  for (const file of ["0001_init.sql", "0002_task_reward_queue.sql", "0003_market_profiles.sql", "0004_wizard_states.sql", "0005_test_grant_kind.sql", "0006_audit_detail.sql", "0007_audit_guards.sql", "0008_market_offer.sql"]) {
    db.exec(readFileSync(`${migrationDir}${file}`, "utf8"));
  }

  const run = (sql: string, params: unknown[]): SqlResult => {
    const r = db.prepare(sql).run(...(params as never[]));
    return { changes: Number(r.changes) };
  };

  return {
    async all<T>(sql: string, ...params: unknown[]) {
      return db.prepare(sql).all(...(params as never[])) as T[];
    },
    async run(sql: string, ...params: unknown[]) {
      return run(sql, params);
    },
    async batch(stmts: Stmt[]) {
      db.exec("BEGIN");
      try {
        const out = stmts.map((s) => run(s.sql, s.params));
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

/** Детерминированный rand для тестов (mulberry32). */
export function seededRand(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Фейковый KVNamespace с управляемыми часами: TTL проверяется по now(). */
export function makeFakeKv(now: () => number): KVNamespace {
  const m = new Map<string, { value: string; expiresAt: number }>();
  return {
    async get(key: string) {
      const item = m.get(key);
      if (!item) return null;
      if (now() >= item.expiresAt) { m.delete(key); return null; }
      return item.value;
    },
    async put(key: string, value: string, options?: { expirationTtl?: number }) {
      m.set(key, { value, expiresAt: options?.expirationTtl ? now() + options.expirationTtl : Number.POSITIVE_INFINITY } as never);
    },
    async delete(key: string) {
      m.delete(key);
    },
    async list(opts?: { prefix?: string }) {
      const keys = [...m.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).map((name) => ({ name }));
      return { keys, list_complete: true, cursor: "", cacheStatus: null, key_count: keys.length } as never;
    },
    getWithMetadata: async () => ({ value: null, metadata: null, cacheStatus: null }) as never,
  } as unknown as KVNamespace;
}

export const T0 = 1_760_000_000; // фиксированное время для тестов
