import type { Sql } from "../types";

/** Идемпотентность апдейта: первый вызов true, повторный — false. */
export async function claimUpdate(sql: Sql, updateId: number, kind: string, ts: number): Promise<boolean> {
  const r = await sql.run("INSERT OR IGNORE INTO ops (update_id, ts, kind) VALUES (?, ?, ?)", updateId, ts, kind);
  return r.changes === 1;
}
