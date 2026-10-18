import type { CreditNotifier, Sql, Stmt } from "../types";
import { DomainError } from "../types";
import { generateCode } from "../logins";
import { auditRich } from "../audit";
import { accrueChecks, accrueStmts, type AccrualOpts } from "./money";

export interface CodeRow {
  id: number;
  code: string;
  kind: "qr" | "promo";
  value: number;
  max_activations: number;
  used_count: number;
  expires_at: number;
  label: string | null;
  active: number;
  created_by: number;
  created_at: number;
}

export interface CreateCodeInput {
  kind: "qr" | "promo";
  value: number;
  maxActivations: number;
  hours: number;
  label: string | null;
  createdBy: number;
}

export async function createCode(sql: Sql, rand: () => number, input: CreateCodeInput, ts: number): Promise<CodeRow> {
  if (!Number.isInteger(input.value) || input.value <= 0) throw new DomainError("Значение кода — целое положительное число");
  if (!Number.isInteger(input.maxActivations) || input.maxActivations <= 0) throw new DomainError("Число активаций — целое положительное");
  // S5-F05: hours из API раньше не валидировался — NaN давал expires_at=NaN
  // и битый код. Предел 8760 ч = год.
  if (!Number.isInteger(input.hours) || input.hours < 1 || input.hours > 8760) throw new DomainError("Срок действия — целое число часов от 1 до 8760");
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = generateCode(rand);
    const r = await sql.run(
      `INSERT INTO codes (code, kind, value, max_activations, used_count, expires_at, label, active, created_by, created_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, 1, ?, ?)`,
      code,
      input.kind,
      input.value,
      input.maxActivations,
      ts + input.hours * 3600,
      input.label,
      input.createdBy,
      ts,
    );
    if (r.changes === 1) {
      const rows = await sql.all<CodeRow>("SELECT * FROM codes WHERE code = ? LIMIT 1", code);
      await auditRich(sql, ts, input.createdBy, "code_create", rows[0]!.id, `${input.kind} ${code} value=${input.value} max=${input.maxActivations} h=${input.hours}`, { kind: input.kind, code, value: input.value, max_activations: input.maxActivations, hours: input.hours, label: input.label });
      return rows[0]!;
    }
  }
  throw new DomainError("Не удалось выдать уникальный код");
}

export interface ActivateOpts extends AccrualOpts {
  qrOldPercent: number;
  qrUsesPerAccount: number;
  qrNewUserHours: number;
}

export type ActivateResult =
  | { ok: true; amount: number; isNewUser: boolean }
  | { ok: false; reason: string };

/**
 * Активация кода участником.
 * Шаг 1 — атомарное резервирование одним UPDATE с условиями.
 * Шаг 2 — проверки (повторная активация, лимит QR, «новый ли участник»).
 * Шаг 3 — batch: активация, журнал, баланс, капы.
 */
export async function activateCode(
  sql: Sql,
  opts: ActivateOpts,
  input: { code: string; accountId: number; accountCreatedAt: number; opId: string },
  ts: number,
  notify?: CreditNotifier,
): Promise<ActivateResult> {
  const code = input.code.trim().toUpperCase();

  const reserve = await sql.run(
    `UPDATE codes SET used_count = used_count + 1
     WHERE code = ? AND active = 1 AND used_count < max_activations AND expires_at > ?`,
    code,
    ts,
  );
  if (reserve.changes === 0) return { ok: false, reason: "Код исчерпан, истёк или не существует" };

  const rows = await sql.all<CodeRow>("SELECT * FROM codes WHERE code = ? LIMIT 1", code);
  const row = rows[0]!;

  const rollback = async () => {
    await sql.run("UPDATE codes SET used_count = used_count - 1 WHERE id = ?", row.id);
  };

  const already = await sql.all<{ id: number }>(
    "SELECT id FROM code_activations WHERE code_id = ? AND account_id = ? LIMIT 1",
    row.id,
    input.accountId,
  );
  if (already.length) {
    await rollback();
    return { ok: false, reason: "Этот код уже активирован вами" };
  }

  if (row.kind === "qr") {
    const uses = await sql.all<{ n: number }>(
      `SELECT COUNT(*) AS n FROM code_activations a JOIN codes c ON c.id = a.code_id
       WHERE c.kind = 'qr' AND a.account_id = ?`,
      input.accountId,
    );
    if ((uses[0]?.n ?? 0) >= opts.qrUsesPerAccount) {
      await rollback();
      return { ok: false, reason: "Лимит активаций QR на сезон исчерпан" };
    }
  }

  const isNewUser =
    ts - input.accountCreatedAt < opts.qrNewUserHours * 3600 &&
    (await sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM code_activations WHERE account_id = ?", input.accountId))[0]!.n === 0;

  const amount = isNewUser ? row.value : Math.floor((row.value * opts.qrOldPercent) / 100);
  if (amount <= 0) {
    await rollback();
    return { ok: false, reason: "Награда за код для зарегистрированных равна нулю" };
  }

  const checks = await accrueChecks(sql, opts, input.accountId, amount, ts);
  if (!checks.ok) {
    await rollback();
    return { ok: false, reason: checks.reason };
  }

  // Активация и начисление — один batch: при сбое вставки активации начисление откатывается.
  try {
    await sql.batch([
      {
        sql: "INSERT INTO code_activations (code_id, account_id, amount, is_new_user, ts) VALUES (?, ?, ?, ?, ?)",
        params: [row.id, input.accountId, amount, isNewUser ? 1 : 0, ts],
      },
      ...accrueStmts(
        {
          toId: input.accountId,
          amount,
          kind: row.kind === "qr" ? "bonus" : "accrual",
          reason: `код ${row.code}${row.label ? ` (${row.label})` : ""}`,
          ref: `code:${row.id}`,
          actorId: input.accountId,
          opId: input.opId,
        },
        ts,
      ),
    ]);
  } catch (e) {
    // Batch откатился (UNIQUE op_id при повторе, дубль активации в гонке) —
    // резерв слота обязан вернуться, иначе used_count утекает навсегда (F-038).
    await rollback();
    return { ok: false, reason: "Не удалось активировать код, попробуйте ещё раз" };
  }
  if (notify) await notify({ accountId: input.accountId, amount, reason: `код ${row.code}${row.label ? ` (${row.label})` : ""}` });
  return { ok: true, amount, isNewUser };
}

export async function listCodes(sql: Sql, createdBy: number | null): Promise<CodeRow[]> {
  if (createdBy === null) return sql.all<CodeRow>("SELECT * FROM codes ORDER BY id DESC LIMIT 200");
  return sql.all<CodeRow>("SELECT * FROM codes WHERE created_by = ? ORDER BY id DESC LIMIT 200", createdBy);
}

export async function codeActivations(sql: Sql, codeId: number): Promise<Array<{ account_id: number; amount: number; is_new_user: number; ts: number }>> {
  return sql.all("SELECT account_id, amount, is_new_user, ts FROM code_activations WHERE code_id = ? ORDER BY ts DESC LIMIT 200", codeId);
}

/**
 * Удаление кода: деактивация плюс сжигание НЕиспользованных активаций
 * компенсирующей записью журнала. Журнал неизменяем, поэтому уже выданные
 * виты не трогаем — сгорает только то, что ещё никто не активировал.
 * Удалить код может его создатель или владелец (F-021: admin не может
 * сжигать чужие коды через API — бот всегда фильтровал, API нет).
 */
export async function deleteCode(
  sql: Sql,
  input: { codeId: number; actorId: number },
  ts: number,
): Promise<{ ok: true; burned: number } | { ok: false; reason: string }> {
  const rows = await sql.all<CodeRow>("SELECT * FROM codes WHERE id = ? LIMIT 1", input.codeId);
  const row = rows[0];
  if (!row) return { ok: false, reason: "Код не найден" };
  if (!row.active) return { ok: false, reason: "Код уже удалён" };
  if (row.created_by !== input.actorId) {
    const actor = await sql.all<{ role: string }>("SELECT role FROM accounts WHERE id = ? AND deleted_at IS NULL", input.actorId);
    if (actor[0]?.role !== "owner") return { ok: false, reason: "Удалить код может только его создатель или владелец" };
  }
  const unused = Math.max(0, row.max_activations - row.used_count);
  const burned = unused * row.value;
  const stmts: Stmt[] = [
    { sql: "UPDATE codes SET active = 0 WHERE id = ? AND active = 1", params: [input.codeId] },
  ];
  if (burned > 0) {
    stmts.push({
      sql: `INSERT INTO ledger (ts, kind, from_id, to_id, amount, reason, ref, actor_id, op_id)
            VALUES (?, 'burn', NULL, NULL, ?, ?, ?, ?, ?)`,
      params: [ts, burned, `сгорание неиспользованных активаций кода ${row.code}`, `code:${row.id}`, input.actorId, `code-delete:${row.id}:${input.actorId}:${ts}`],
    });
  }
  const results = await sql.batch(stmts);
  if (results[0]?.changes !== 1) return { ok: false, reason: "Код уже удалён" };
  await auditRich(sql, ts, input.actorId, "code_delete", row.id, `code=${row.code} unused_burned=${burned}`, { code: row.code, kind: row.kind, used_count: row.used_count, max_activations: row.max_activations, burned });
  return { ok: true, burned };
}
