import type { AccountRow, Sql } from "../types";
import { DomainError } from "../types";
import { generateLogin } from "../logins";
import { audit } from "../audit";

export const SYSTEM_TREASURY = "treasury";
export const SYSTEM_BURN = "burn";
export const CONFIGURED_OWNER_TG_ID = 673947355;

/** Системные счета создаются один раз; вызывается при старте и в тестах. */
export async function ensureSystemAccounts(sql: Sql, ts: number): Promise<void> {
  for (const kind of [SYSTEM_TREASURY, SYSTEM_BURN]) {
    // ON CONFLICT здесь бесполезен: уникальные колонки (tg_id, login) вставляются NULL,
    // а NULL в SQLite не конфликтуют. Поэтому сначала смотрим, есть ли счёт.
    const existing = await sql.all<AccountRow>("SELECT id FROM accounts WHERE kind = ? LIMIT 1", kind);
    if (existing.length) continue;
    const r = await sql.run("INSERT INTO accounts (kind, role, created_at) VALUES (?, 'user', ?)", kind, ts);
    if (r.changes === 1) {
      const row = await sql.all<AccountRow>("SELECT id FROM accounts WHERE kind = ? LIMIT 1", kind);
      await sql.run("INSERT INTO balances (account_id, balance, updated_at) VALUES (?, 0, ?)", row[0]!.id, ts);
    }
  }
}

export async function systemAccountId(sql: Sql, kind: string): Promise<number> {
  const rows = await sql.all<AccountRow>("SELECT id FROM accounts WHERE kind = ? LIMIT 1", kind);
  if (!rows.length) throw new DomainError("system account missing");
  return rows[0]!.id;
}

export async function findByTgId(sql: Sql, tgId: number): Promise<AccountRow | null> {
  const rows = await sql.all<AccountRow>("SELECT * FROM accounts WHERE tg_id = ? LIMIT 1", tgId);
  return rows[0] ?? null;
}

export async function findByLogin(sql: Sql, login: string): Promise<AccountRow | null> {
  const rows = await sql.all<AccountRow>("SELECT * FROM accounts WHERE login = ? LIMIT 1", login.toUpperCase());
  return rows[0] ?? null;
}

export async function findById(sql: Sql, id: number): Promise<AccountRow | null> {
  const rows = await sql.all<AccountRow>("SELECT * FROM accounts WHERE id = ? LIMIT 1", id);
  return rows[0] ?? null;
}

export interface RegisterInput {
  tgId: number;
  nick: string | null;
  tgUsername: string | null;
}

export async function register(
  sql: Sql,
  opts: { loginLength: number; loginAlphabet: string },
  rand: () => number,
  input: RegisterInput,
  ts: number,
): Promise<AccountRow> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const login = generateLogin(rand, opts.loginLength, opts.loginAlphabet);
    const r = await sql.run(
      `INSERT INTO accounts (kind, tg_id, login, nick, tg_username, role, created_at)
       VALUES ('user', ?, ?, ?, ?, ?, ?)`,
      input.tgId,
      login,
      input.nick,
      input.tgUsername,
      input.tgId === CONFIGURED_OWNER_TG_ID ? "owner" : "user",
      ts,
    );
    if (r.changes === 1) {
      const acc = await findByTgId(sql, input.tgId);
      await sql.run("INSERT INTO balances (account_id, balance, updated_at) VALUES (?, 0, ?)", acc!.id, ts);
      return acc!;
    }
  }
  throw new DomainError("Не удалось выдать уникальный логин");
}

/** Фиксированный владелец восстанавливается и в уже созданном аккаунте. */
export async function ensureConfiguredOwner(sql: Sql, acc: AccountRow, ts: number): Promise<AccountRow> {
  if (acc.tg_id !== CONFIGURED_OWNER_TG_ID || acc.role === "owner") return acc;
  await sql.run("UPDATE accounts SET role = 'owner', is_duty = 0 WHERE id = ?", acc.id);
  await audit(sql, ts, acc.id, "owner_restore", acc.id, "configured Telegram owner");
  return (await findByTgId(sql, CONFIGURED_OWNER_TG_ID))!;
}

export async function balanceOf(sql: Sql, accountId: number): Promise<number> {
  const rows = await sql.all<{ balance: number }>("SELECT balance FROM balances WHERE account_id = ?", accountId);
  return rows[0]?.balance ?? 0;
}

/** Смена имени участника. Логин не меняется: это отдельная неизменяемая идентичность. */
export async function setNick(
  sql: Sql,
  input: { accountId: number; nick: string; actorId: number; ts: number },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const nick = input.nick.trim();
  if (!nick) return { ok: false, reason: "Имя не может быть пустым" };
  if (nick.length > 64) return { ok: false, reason: "Имя слишком длинное (максимум 64 символа)" };
  const rows = await sql.all<{ id: number; deleted_at: number | null }>(
    "SELECT id, deleted_at FROM accounts WHERE id = ?",
    input.accountId,
  );
  if (!rows.length || rows[0]!.deleted_at !== null) return { ok: false, reason: "Участник не найден" };
  const r = await sql.run("UPDATE accounts SET nick = ? WHERE id = ?", nick, input.accountId);
  if (r.changes !== 1) return { ok: false, reason: "Не удалось изменить имя" };
  await audit(sql, input.ts, input.actorId, "nick_change", input.accountId, nick);
  return { ok: true };
}

export async function setRole(sql: Sql, actorId: number, accountId: number, role: string, isDuty: number, ts: number): Promise<void> {
  await sql.run("UPDATE accounts SET role = ?, is_duty = ? WHERE id = ?", role, isDuty, accountId);
  await audit(sql, ts, actorId, role === "user" ? "role_revoke" : "role_grant", accountId, `role=${role} duty=${isDuty}`);
}

/**
 * Удаление аккаунта: остаток сжигается записью в журнал, персональные поля обнуляются.
 * Строки журнала остаются (история системы обезличена).
 */
export async function deleteAccount(
  sql: Sql,
  accountId: number,
  burnId: number,
  opts: { burnOnDelete: number },
  ts: number,
): Promise<number> {
  let rest = await balanceOf(sql, accountId);
  if (opts.burnOnDelete && rest > 0) {
    // op_id БЕЗ ts: `del:<accountId>` — UNIQUE ledger закрывает гонку двух
    // /delme (F-035). Раньше op_id содержал ts, и два параллельных удаления на
    // разных секундах давали разные op_id — оба коммитились, burn из воздуха.
    try {
      await sql.batch([
        {
          sql: `INSERT INTO ledger (ts, kind, from_id, to_id, amount, reason, ref, actor_id, op_id)
                VALUES (?, 'burn', ?, ?, ?, 'удаление аккаунта', NULL, ?, ?)`,
          params: [ts, accountId, burnId, rest, accountId, `del:${accountId}`],
        },
        { sql: "UPDATE balances SET balance = 0, updated_at = ? WHERE account_id = ?", params: [ts, accountId] },
        { sql: "UPDATE balances SET balance = balance + ?, updated_at = ? WHERE account_id = ?", params: [rest, ts, burnId] },
      ]);
    } catch {
      // Второй /delme в гонке: op_id уже занят, batch откатился — остаток сожжён
      // первым удалением, повторно жечь нельзя. Обезличивание ниже идемпотентно.
      rest = 0;
    }
  }
  await sql.run(
    `UPDATE accounts SET tg_id = NULL, login = NULL, nick = NULL, tg_username = NULL, deleted_at = ? WHERE id = ?`,
    ts,
    accountId,
  );
  await audit(sql, ts, accountId, "delete_account", accountId, `burned=${opts.burnOnDelete ? rest : 0}`);
  return rest;
}
