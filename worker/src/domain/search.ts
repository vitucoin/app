import type { AccountRow, Sql } from "../types";

/**
 * Поиск участника по логину. Точное совпадение приоритетнее: если логин найден
 * целиком, префиксный поиск не выполняется. Логины хранятся в верхнем регистре.
 */
export async function searchByLogin(sql: Sql, query: string, limit = 10): Promise<AccountRow[]> {
  const q = query.trim().toUpperCase();
  if (!q) return [];
  const exact = await sql.all<AccountRow>(
    "SELECT * FROM accounts WHERE login = ? AND deleted_at IS NULL AND kind = 'user' LIMIT 1",
    q,
  );
  if (exact.length) return exact;
  // Спецсимволы LIKE (% и _) вырезаются; логины — только латиница+цифры.
  // Если после вырезания префикс пустой (запрос из одних спецсимволов) —
  // LIKE '%' вернул бы ВСЕ логины, поэтому отдаём пустой список.
  const prefix = q.replace(/[%_]/g, "");
  if (!prefix) return [];
  return sql.all<AccountRow>(
    "SELECT * FROM accounts WHERE login LIKE ? AND deleted_at IS NULL AND kind = 'user' ORDER BY login LIMIT ?",
    `${prefix}%`,
    limit,
  );
}
