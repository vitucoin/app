import type { Sql } from "../types";
import { DomainError } from "../types";
import { audit } from "../audit";

export interface Reputation { average: number | null; count: number }
export interface Profile {
  id: number;
  login: string | null;
  nick: string | null;
  tg_username: string | null;
  role: string;
  school_reputation: Reputation;
  order_reputation: Reputation;
  completed_orders: number;
}

export async function getProfile(sql: Sql, accountId: number): Promise<Profile> {
  const rows = await sql.all<{ id:number; login:string|null; nick:string|null; tg_username:string|null; role:string }>(
    "SELECT id, login, nick, tg_username, role FROM accounts WHERE id = ? AND deleted_at IS NULL", accountId,
  );
  if (!rows[0]) throw new DomainError("Участник не найден", 404);
  const school = await sql.all<{ average:number|null; count:number }>(
    "SELECT AVG(score) AS average, COUNT(*) AS count FROM school_ratings WHERE target_id = ?", accountId,
  );
  const orders = await sql.all<{ average:number|null; count:number }>(
    "SELECT AVG(score) AS average, COUNT(*) AS count FROM market_ratings WHERE target_id = ? AND kind = 'orders'", accountId,
  );
  const completed = await sql.all<{ count:number }>(
    "SELECT COUNT(*) AS count FROM market_orders WHERE seller_id = ? AND status = 'released'", accountId,
  );
  return {
    ...rows[0],
    school_reputation: { average: school[0]?.average ?? null, count: Number(school[0]?.count ?? 0) },
    order_reputation: { average: orders[0]?.average ?? null, count: Number(orders[0]?.count ?? 0) },
    completed_orders: Number(completed[0]?.count ?? 0),
  };
}

export async function rateSchool(sql: Sql, input: { raterId:number; targetId:number; score:number; comment:string|null; ts:number }): Promise<{ok:true}|{ok:false;reason:string}> {
  if (input.raterId === input.targetId) return { ok:false, reason:"Нельзя оценить самого себя" };
  if (!Number.isInteger(input.score) || input.score < 1 || input.score > 5) return { ok:false, reason:"Оценка должна быть от 1 до 5" };
  const target = await sql.all("SELECT id FROM accounts WHERE id = ? AND deleted_at IS NULL", input.targetId);
  if (!target[0]) return { ok:false, reason:"Участник не найден" };
  const old = await sql.all<{updated_at:number}>("SELECT updated_at FROM school_ratings WHERE rater_id = ? AND target_id = ?", input.raterId, input.targetId);
  if (old[0] && input.ts - old[0].updated_at < 7 * 86400) return { ok:false, reason:"Оценку можно менять не чаще одного раза в неделю" };
  await sql.run(`INSERT INTO school_ratings (rater_id,target_id,score,comment,created_at,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(rater_id,target_id) DO UPDATE SET score=excluded.score,comment=excluded.comment,updated_at=excluded.updated_at`, input.raterId, input.targetId, input.score, input.comment, input.ts, input.ts);
  await audit(sql, input.ts, input.raterId, old[0] ? "school_rating_update" : "school_rating_create", input.targetId, `score=${input.score}`);
  return { ok:true };
}
