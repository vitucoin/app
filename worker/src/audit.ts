import type { Sql } from "./types";

export async function audit(
  sql: Sql,
  ts: number,
  actorId: number | null,
  action: string,
  targetId: number | null,
  detail: string | null,
): Promise<void> {
  await sql.run(
    "INSERT INTO audit_log (ts, actor_id, action, target_id, detail) VALUES (?, ?, ?, ?, ?)",
    ts,
    actorId,
    action,
    targetId,
    detail,
  );
}
