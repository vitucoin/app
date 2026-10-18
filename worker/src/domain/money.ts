import type { CreditNotifier, LedgerRow, Sql, Stmt } from "../types";
import { DomainError } from "../types";
import { balanceOf } from "./accounts";
import { dayKey, monthKey } from "../time";
import { audit, auditRich } from "../audit";

export interface TransferInput {
  fromId: number;
  toId: number;
  amount: number;
  reason?: string | null;
}

export interface TransferResult {
  opId: string;
  ledgerIds: [number, number];
}

/**
 * Перевод: одна запись журнала (from и to в одной строке) плюс движение двух балансов
 * одним batch. Идемпотентность по opId. Отрицательный баланс прерывает весь batch
 * триггером базы.
 *
 * Решение против «двух записей на перевод»: при двух записях перевод дублировался бы
 * в истории каждого участника (обе строки матчатся по from_id/to_id), а сверка
 * целостности считала бы сумму вдвое. Одна строка сохраняет все инварианты.
 */
export async function transfer(sql: Sql, input: TransferInput, opId: string, ts: number, notify?: CreditNotifier): Promise<TransferResult> {
  if (!Number.isInteger(input.amount) || input.amount <= 0) throw new DomainError("Сумма должна быть целым положительным числом");
  if (input.fromId === input.toId) throw new DomainError("Нельзя перевести самому себе");

  await sql.batch([
    {
      sql: `INSERT INTO ledger (ts, kind, from_id, to_id, amount, reason, ref, actor_id, op_id)
            VALUES (?, 'transfer', ?, ?, ?, ?, NULL, ?, ?)`,
      params: [ts, input.fromId, input.toId, input.amount, input.reason ?? null, input.fromId, opId],
    },
    { sql: "UPDATE balances SET balance = balance - ?, updated_at = ? WHERE account_id = ?", params: [input.amount, ts, input.fromId] },
    { sql: "UPDATE balances SET balance = balance + ?, updated_at = ? WHERE account_id = ?", params: [input.amount, ts, input.toId] },
  ]);
  if (notify) await notify({ accountId: input.toId, amount: input.amount, reason: input.reason ?? "перевод", fromId: input.fromId });
  return { opId, ledgerIds: [0, 0] };
}

export interface AccrualOpts {
  capMonth: number;
  capDay: number;
  capSeason: number;
}

export interface AccrualInput {
  toId: number;
  amount: number;
  kind: LedgerRow["kind"];
  reason: string | null;
  ref: string | null;
  actorId: number | null;
  opId: string;
  /**
   * Писать ли сумму в суточные/месячные accrual_counters. false — для наград
   * за задания: они не ограничены капами (решение владельца 16-17.10) и не
   * должны занимать место в лимитах эмиссии кодов (F-036).
   */
  countCaps?: boolean;
}

/**
 * Эмиссия, входящая в сезонный счётчик: accrual и bonus. Тестовые начисления
 * исключаются надёжным признаком — kind='test_grant' (миграция 0005), а не
 * пользовательской строкой reason (F-040: reason обходился владельцем).
 * Legacy-записи 'bonus' с reason='тестовое начисление' исключены ОДИН РАЗ
 * при инициализации счётчика миграцией 0007; в рантайме reason не проверяется.
 */
export function countsToSeason(kind: LedgerRow["kind"]): boolean {
  return kind === "accrual" || kind === "bonus";
}

/** Проверки капов без записи. Возвращает причину отказа или ok. */
export async function accrueChecks(
  sql: Sql,
  opts: AccrualOpts,
  toId: number,
  amount: number,
  ts: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const mKey = monthKey(ts);
  const dKey = dayKey(ts);

  // Сезонный кап — материализованный счётчик (миграция 0007), а не SCAN ledger
  // на каждой активации (F-010). «Сезон» = весь срок работы системы (F-039,
  // DECISIONS 18.10): счётчик monotonно растёт и не сбрасывается.
  const season = await sql.all<{ total: number }>(
    "SELECT COALESCE(total, 0) AS total FROM season_counter WHERE id = 1",
  );
  if ((season[0]?.total ?? 0) + amount > opts.capSeason)
    return { ok: false, reason: `Исчерпан сезонный лимит эмиссии: всего за сезон ${season[0]?.total ?? 0} из ${opts.capSeason} витов, запрошено ${amount}.` };

  const month = await sql.all<{ total: number }>(
    "SELECT total FROM accrual_counters WHERE account_id = ? AND period = ?",
    toId,
    mKey,
  );
  if ((month[0]?.total ?? 0) + amount > opts.capMonth)
    return { ok: false, reason: `Исчерпан месячный лимит начисления: за этот месяц уже ${month[0]?.total ?? 0} из ${opts.capMonth} витов, запрошено ${amount}.` };

  const day = await sql.all<{ total: number }>(
    "SELECT total FROM accrual_counters WHERE account_id = ? AND period = ?",
    toId,
    dKey,
  );
  if ((day[0]?.total ?? 0) + amount > opts.capDay)
    return { ok: false, reason: `Исчерпан суточный лимит начисления: за сегодня уже ${day[0]?.total ?? 0} из ${opts.capDay} витов, запрошено ${amount}. Лимит обновляется каждый день.` };

  return { ok: true };
}

/** Записи начисления: журнал, баланс, счётчики капов. Вставляются в общий batch вызывающего. */
export function accrueStmts(input: AccrualInput, ts: number): Stmt[] {
  const mKey = monthKey(ts);
  const dKey = dayKey(ts);
  const stmts: Stmt[] = [
    {
      sql: `INSERT INTO ledger (ts, kind, from_id, to_id, amount, reason, ref, actor_id, op_id)
            VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      params: [ts, input.kind, input.toId, input.amount, input.reason, input.ref, input.actorId, input.opId],
    },
    { sql: "UPDATE balances SET balance = balance + ?, updated_at = ? WHERE account_id = ?", params: [input.amount, ts, input.toId] },
  ];
  if (input.countCaps !== false) {
    stmts.push(
      {
        sql: `INSERT INTO accrual_counters (account_id, period, total) VALUES (?, ?, ?)
              ON CONFLICT(account_id, period) DO UPDATE SET total = total + excluded.total`,
        params: [input.toId, mKey, input.amount],
      },
      {
        sql: `INSERT INTO accrual_counters (account_id, period, total) VALUES (?, ?, ?)
              ON CONFLICT(account_id, period) DO UPDATE SET total = total + excluded.total`,
        params: [input.toId, dKey, input.amount],
      },
    );
  }
  if (countsToSeason(input.kind)) {
    stmts.push({
      sql: "UPDATE season_counter SET total = total + ?, updated_at = ? WHERE id = 1",
      params: [input.amount, ts],
    });
  }
  return stmts;
}

/**
 * Начисление от системного источника (эмиссия): код, задание, корректировка владельца.
 * Капы считаются условно: если кап выбран, начисления нет.
 */
export async function accrue(
  sql: Sql,
  opts: AccrualOpts,
  input: AccrualInput,
  ts: number,
  notify?: CreditNotifier,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!Number.isInteger(input.amount) || input.amount <= 0) throw new DomainError("Сумма должна быть целым положительным числом");
  const checks = await accrueChecks(sql, opts, input.toId, input.amount, ts);
  if (!checks.ok) return checks;
  await sql.batch(accrueStmts(input, ts));
  if (notify) await notify({ accountId: input.toId, amount: input.amount, reason: input.reason ?? "начисление" });
  return { ok: true };
}

/** Только для изолированного тестового бота: не применяет экономические капы. */
export async function testGrant(sql: Sql, input: Omit<AccrualInput, "kind" | "reason" | "ref">, ts: number): Promise<void> {
  if (!Number.isInteger(input.amount) || input.amount <= 0) throw new DomainError("Сумма должна быть целым положительным числом");
  // countCaps: false — тестовая эмиссия не занимает суточные/месячные счётчики
  // (урок §36: тестовые начисления не должны ломать прод-капы).
  await sql.batch(accrueStmts({ ...input, kind: "test_grant", reason: "тестовое начисление", ref: null, countCaps: false }, ts));
}

/** Корректировка владельца: компенсирующая запись. Положительная сумма — начисление, отрицательная — списание. */
export async function correct(
  sql: Sql,
  opts: AccrualOpts,
  input: { accountId: number; amount: number; reason: string; actorId: number; opId: string },
  ts: number,
  notify?: CreditNotifier,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!Number.isInteger(input.amount) || input.amount === 0) throw new DomainError("Сумма корректировки — целое, не ноль");
  if (input.amount > 0) {
    const r = await accrue(sql, opts, {
      toId: input.accountId,
      amount: input.amount,
      kind: "correction",
      reason: input.reason,
      ref: null,
      actorId: input.actorId,
      opId: input.opId,
    }, ts);
    if (!r.ok) return r;
    if (notify) await notify({ accountId: input.accountId, amount: input.amount, reason: input.reason });
    await auditRich(sql, ts, input.actorId, "correction", input.accountId, `+${input.amount} ${input.reason}`, { amount: input.amount, reason: input.reason, op_id: input.opId });
    return { ok: true };
  }
  const amount = -input.amount;
  const bal = await balanceOf(sql, input.accountId);
  if (bal < amount) return { ok: false, reason: "Недостаточно витов для списания корректировкой" };
  await sql.batch([
    {
      sql: `INSERT INTO ledger (ts, kind, from_id, to_id, amount, reason, ref, actor_id, op_id)
            VALUES (?, 'correction', ?, NULL, ?, ?, NULL, ?, ?)`,
      params: [ts, input.accountId, amount, input.reason, input.actorId, input.opId],
    },
    { sql: "UPDATE balances SET balance = balance - ?, updated_at = ? WHERE account_id = ?", params: [amount, ts, input.accountId] },
  ]);
  await auditRich(sql, ts, input.actorId, "correction", input.accountId, `-${amount} ${input.reason}`, { amount: -amount, reason: input.reason, op_id: input.opId });
  return { ok: true };
}

export interface HistoryItem {
  id: number;
  ts: number;
  kind: string;
  direction: "in" | "out";
  counterparty: number | null;
  amount: number;
  reason: string | null;
  ref: string | null;
}

export async function history(sql: Sql, accountId: number, limit = 20, offset = 0): Promise<HistoryItem[]> {
  const rows = await sql.all<LedgerRow & { dir: string; counterparty: number | null }>(
    `SELECT *, CASE WHEN from_id = ? THEN 'out' ELSE 'in' END AS dir,
            CASE WHEN from_id = ? THEN to_id ELSE from_id END AS counterparty
     FROM ledger WHERE from_id = ? OR to_id = ? ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`,
    accountId,
    accountId,
    accountId,
    accountId,
    limit,
    offset,
  );
  return rows.map((r) => ({
    id: r.id,
    ts: r.ts,
    kind: r.kind,
    direction: r.dir === "out" ? "out" : "in",
    counterparty: r.counterparty,
    amount: r.amount,
    reason: r.reason,
    ref: r.ref,
  }));
}

/**
 * Сверка целостности: сумма журнала по счёту против кэша баланса.
 * Один запрос: агрегат журнала LEFT JOIN balances; аккаунт без строки
 * balances трактуется как кэш 0 (зеркалит семантику balanceOf).
 */
export async function integrityCheck(sql: Sql): Promise<Array<{ account_id: number; journal: number; cached: number }>> {
  return sql.all<{ account_id: number; journal: number; cached: number }>(
    `SELECT j.account_id, j.journal, COALESCE(b.balance, 0) AS cached FROM (
       SELECT account_id, SUM(delta) AS journal FROM (
         SELECT from_id AS account_id, -amount AS delta FROM ledger WHERE from_id IS NOT NULL
         UNION ALL
         SELECT to_id AS account_id, amount AS delta FROM ledger WHERE to_id IS NOT NULL
       ) GROUP BY account_id
     ) j
     LEFT JOIN balances b ON b.account_id = j.account_id
     WHERE j.journal <> COALESCE(b.balance, 0)`,
  );
}
