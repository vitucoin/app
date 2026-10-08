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
  const migration = readFileSync(fileURLToPath(new URL("../migrations/0001_init.sql", import.meta.url)), "utf8");
  db.exec(migration);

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

export const T0 = 1_760_000_000; // фиксированное время для тестов
