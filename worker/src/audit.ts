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

/**
 * Аудит со структурированными подробностями: человекочитаемая строка в detail
 * плюс машиночитаемый meta в detail_json (миграция 0006). Подробности денежных
 * и модерационных действий обязаны попадать в лог: по нему разбирают споры.
 */
export async function auditRich(
  sql: Sql,
  ts: number,
  actorId: number | null,
  action: string,
  targetId: number | null,
  detail: string | null,
  meta?: Record<string, unknown>,
): Promise<void> {
  await sql.run(
    "INSERT INTO audit_log (ts, actor_id, action, target_id, detail, detail_json) VALUES (?, ?, ?, ?, ?, ?)",
    ts,
    actorId,
    action,
    targetId,
    meta ? `${detail ?? ""} | ${JSON.stringify(meta)}` : detail,
    meta ? JSON.stringify(meta) : null,
  );
}
