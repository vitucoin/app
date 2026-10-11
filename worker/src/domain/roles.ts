import type { AccountRow, Sql } from "../types";
import { DomainError } from "../types";

export type Role = "owner" | "admin" | "user";

export function isOwner(acc: AccountRow): boolean {
  return acc.role === "owner";
}

export function isModerator(acc: AccountRow): boolean {
  return acc.role === "owner" || acc.role === "admin";
}

export function canRepair(acc: AccountRow): boolean {
  return acc.role === "owner" || acc.is_duty === 1;
}

export function canUseTestGrant(acc: AccountRow | null, testMode: boolean): boolean {
  return testMode && acc?.role === "owner";
}

/** Движение витов — только owner. Админ не двигает баланс ни одним способом. */
export function assertOwner(acc: AccountRow | null): AccountRow {
  if (!acc || acc.role !== "owner") throw new DomainError("недостаточно прав: это действие доступно только владельцу", 403);
  return acc;
}

export function assertModerator(acc: AccountRow | null): AccountRow {
  if (!acc || (acc.role !== "owner" && acc.role !== "admin")) throw new DomainError("недостаточно прав: нужно право модерации", 403);
  return acc;
}

export function assertActive(acc: AccountRow | null): AccountRow {
  if (!acc) throw new DomainError("участник не найден", 403);
  if (acc.deleted_at !== null) throw new DomainError("участник удалён", 403);
  if (acc.frozen_at !== null) throw new DomainError(`аккаунт заморожен: ${acc.frozen_reason ?? "без причины"}`, 403);
  return acc;
}

export async function adminsList(sql: Sql): Promise<AccountRow[]> {
  return sql.all<AccountRow>("SELECT * FROM accounts WHERE role IN ('owner','admin') AND deleted_at IS NULL ORDER BY id");
}
