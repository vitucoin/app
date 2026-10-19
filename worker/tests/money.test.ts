import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { ensureSystemAccounts, register, findByLogin, balanceOf, deleteAccount, systemAccountId } from "../src/domain/accounts";
import { accrue, correct, history, integrityCheck, testGrant, transfer } from "../src/domain/money";
import { claimUpdate } from "../src/domain/ops";
import { DEFAULT_SETTINGS } from "../src/settings";

const caps = {
  capMonth: DEFAULT_SETTINGS.capMonth,
  capDay: DEFAULT_SETTINGS.capDay,
  capSeason: DEFAULT_SETTINGS.capSeason,
};

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(42);
  const a = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1, nick: "A", tgUsername: "a" }, T0);
  const b = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 2, nick: "B", tgUsername: "b" }, T0);
  return { sql, a, b };
}

describe("идемпотентность", () => {
  it("один и тот же update_id обрабатывается один раз", async () => {
    const { sql, a, b } = await setup();
    await accrue(sql, caps, { toId: a.id, amount: 100, kind: "accrual", reason: "старт", ref: null, actorId: null, opId: "op0" }, T0);

    const first = await claimUpdate(sql, 777, "transfer", T0);
    expect(first).toBe(true);
    if (first) await transfer(sql, { fromId: a.id, toId: b.id, amount: 40 }, "op1", T0);

    const second = await claimUpdate(sql, 777, "transfer", T0);
    expect(second).toBe(false);
    // повторная обработка не должна ничего списать
    expect(await balanceOf(sql, a.id)).toBe(60);
    expect(await balanceOf(sql, b.id)).toBe(40);
  });
});

describe("перевод", () => {
  it("недостаточно средств: отказ, журнал и балансы не изменились", async () => {
    const { sql, a, b } = await setup();
    await accrue(sql, caps, { toId: a.id, amount: 10, kind: "accrual", reason: "старт", ref: null, actorId: null, opId: "op0" }, T0);

    await expect(transfer(sql, { fromId: a.id, toId: b.id, amount: 50 }, "op1", T0)).rejects.toThrow();
    expect(await balanceOf(sql, a.id)).toBe(10);
    expect(await balanceOf(sql, b.id)).toBe(0);
    const h = await history(sql, a.id);
    expect(h.filter((x) => x.kind === "transfer")).toHaveLength(0);
  });

  it("отрицательный баланс невозможен даже прямым UPDATE", async () => {
    const { sql, a } = await setup();
    await accrue(sql, caps, { toId: a.id, amount: 5, kind: "accrual", reason: "старт", ref: null, actorId: null, opId: "op0" }, T0);
    await expect(sql.run("UPDATE balances SET balance = balance - 10 WHERE account_id = ?", a.id)).rejects.toThrow(/insufficient funds/);
  });

  it("самому себе перевести нельзя", async () => {
    const { sql, a } = await setup();
    await expect(transfer(sql, { fromId: a.id, toId: a.id, amount: 1 }, "op1", T0)).rejects.toThrow(/самому себе/);
  });

  it("дробная сумма отклоняется", async () => {
    const { sql, a, b } = await setup();
    await expect(transfer(sql, { fromId: a.id, toId: b.id, amount: 1.5 }, "op1", T0)).rejects.toThrow();
  });

  it("уведомляет получателя о входящем переводе", async () => {
    const { sql, a, b } = await setup();
    await accrue(sql, caps, { toId: a.id, amount: 100, kind: "accrual", reason: "старт", ref: null, actorId: null, opId: "op0" }, T0);
    const notices: Array<{ accountId: number; amount: number; reason: string; fromId?: number | null }> = [];
    await transfer(sql, { fromId: a.id, toId: b.id, amount: 35 }, "op-notify", T0, async (notice) => { notices.push(notice); });
    expect(notices).toEqual([{ accountId: b.id, amount: 35, reason: "перевод", fromId: a.id }]);
  });

  it("перевод пишет одну запись журнала и двигает оба баланса", async () => {
    const { sql, a, b } = await setup();
    await accrue(sql, caps, { toId: a.id, amount: 100, kind: "accrual", reason: "старт", ref: null, actorId: null, opId: "op0" }, T0);
    await transfer(sql, { fromId: a.id, toId: b.id, amount: 35 }, "op1", T0);
    expect(await balanceOf(sql, a.id)).toBe(65);
    expect(await balanceOf(sql, b.id)).toBe(35);
    const h = await history(sql, b.id);
    expect(h.filter((x) => x.kind === "transfer")).toHaveLength(1);
    expect(h[0]!.direction).toBe("in");
    expect(h[0]!.counterparty).toBe(a.id);
    const ha = await history(sql, a.id);
    expect(ha.filter((x) => x.kind === "transfer")).toHaveLength(1);
    expect(ha[0]!.direction).toBe("out");
    expect(await integrityCheck(sql)).toEqual([]);
  });
});

describe("журнал только на добавление", () => {
  it("UPDATE и DELETE по ledger прерываются", async () => {
    const { sql, a } = await setup();
    await accrue(sql, caps, { toId: a.id, amount: 10, kind: "accrual", reason: "старт", ref: null, actorId: null, opId: "op0" }, T0);
    await expect(sql.run("UPDATE ledger SET amount = 999 WHERE id = 1")).rejects.toThrow(/append-only/);
    await expect(sql.run("DELETE FROM ledger WHERE id = 1")).rejects.toThrow(/append-only/);
  });
});

describe("капы начисления", () => {
  it("суточный кап: начисления нет", async () => {
    const { sql, a } = await setup();
    const r = await accrue(sql, { ...caps, capDay: 50 }, { toId: a.id, amount: 60, kind: "accrual", reason: "x", ref: null, actorId: null, opId: "op1" }, T0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("Исчерпан суточный лимит начисления");
    expect(await balanceOf(sql, a.id)).toBe(0);
  });

  it("месячный кап: начисления нет", async () => {
    const { sql, a } = await setup();
    // суточный кап задран, чтобы сработал именно месячный; месячный задан явно,
    // чтобы тест не зависел от дефолта настроек
    const monthOnly = { ...caps, capDay: 100000, capMonth: 1000 };
    await accrue(sql, monthOnly, { toId: a.id, amount: 900, kind: "accrual", reason: "x", ref: null, actorId: null, opId: "op1" }, T0);
    const r = await accrue(sql, monthOnly, { toId: a.id, amount: 200, kind: "accrual", reason: "y", ref: null, actorId: null, opId: "op2" }, T0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("Исчерпан месячный лимит начисления");
  });

  it("сезонный кап на систему", async () => {
    const { sql, a } = await setup();
    const r = await accrue(sql, { ...caps, capSeason: 100 }, { toId: a.id, amount: 150, kind: "bonus", reason: "x", ref: null, actorId: null, opId: "op1" }, T0);
    expect(r.ok).toBe(false);
  });
});

describe("корректировка владельца", () => {
  it("тестовое начисление не ограничено экономическими капами и оставляет запись в журнале", async () => {
    const sql = makeSql();
    await ensureSystemAccounts(sql, T0);
    const acc = await register(sql, DEFAULT_SETTINGS, seededRand(17), { tgId: 2, nick: "T", tgUsername: "t" }, T0);
    await testGrant(sql, { toId: acc.id, amount: 1_000_000, actorId: acc.id, opId: "test-grant" }, T0);
    expect(await balanceOf(sql, acc.id)).toBe(1_000_000);
    expect((await sql.all<{ kind: string; reason: string }>("SELECT kind, reason FROM ledger WHERE op_id = ?", "test-grant"))[0]).toEqual({ kind: "test_grant", reason: "тестовое начисление" });
  });

  it("тестовая эмиссия не блокирует сезонный кап", async () => {
    const sql = makeSql();
    await ensureSystemAccounts(sql, T0);
    const acc = await register(sql, DEFAULT_SETTINGS, seededRand(23), { tgId: 3, nick: "S", tgUsername: "s" }, T0);
    // сезонный кап маленький; тестовое начисление на порядок больше —
    // оно пишется kind='test_grant' и в сезонный счётчик не попадает;
    // суточные/месячные счётчики testGrant тоже не пополняет (countCaps: false)
    const tightCaps = { ...caps, capSeason: 1000, capMonth: 2_000_000, capDay: 2_000_000 };
    await testGrant(sql, { toId: acc.id, amount: 1_000_000, actorId: acc.id, opId: "tg-big" }, T0);

    const r = await accrue(sql, tightCaps, { toId: acc.id, amount: 10, kind: "accrual", reason: "код", ref: null, actorId: null, opId: "op-after-grant" }, T0);
    expect(r).toEqual({ ok: true });

    // обычное начисление сверх сезонного капа по-прежнему отклоняется
    const over = await accrue(sql, tightCaps, { toId: acc.id, amount: 1000, kind: "accrual", reason: "x", ref: null, actorId: null, opId: "op-over-season" }, T0);
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.reason).toContain("Исчерпан сезонный лимит эмиссии");

    // сверка целостности учитывает test_grant как реальное движение баланса
    expect(await integrityCheck(sql)).toEqual([]);
  });

  it("сезонный счётчик материализован: legacy-записи журнала его не двигают, реальная эмиссия считается", async () => {
    // Сезонный кап читает season_counter (миграция 0007), а не сканирует ledger
    // (F-010). Legacy-записи исключены ОДИН РАЗ при инициализации счётчика
    // миграцией; в рантайме reason не проверяется — обход «тестовое начисление»
    // закрыт (F-040): считается kind, и только kind.
    const sql = makeSql();
    await ensureSystemAccounts(sql, T0);
    const acc = await register(sql, DEFAULT_SETTINGS, seededRand(24), { tgId: 4, nick: "L", tgUsername: "l" }, T0);
    // Прямая вставка в журнал в обход accrueStmts счётчик не двигает.
    await sql.run(
      "INSERT INTO ledger (ts, kind, from_id, to_id, amount, reason, ref, actor_id, op_id) VALUES (?, 'bonus', NULL, ?, ?, 'код ABC12345', NULL, ?, ?)",
      T0, acc.id, 1_000_000, acc.id, "legacy-direct-insert",
    );
    await sql.run("UPDATE balances SET balance = balance + 1000000 WHERE account_id = ?", acc.id);

    const tightCaps = { ...caps, capSeason: 1000, capMonth: 2_000_000, capDay: 2_000_000 };
    const r = await accrue(sql, tightCaps, { toId: acc.id, amount: 10, kind: "accrual", reason: "код", ref: null, actorId: null, opId: "op-legacy" }, T0);
    expect(r).toEqual({ ok: true });
    expect((await sql.all<{ total: number }>("SELECT total FROM season_counter WHERE id = 1"))[0]!.total).toBe(10);

    // Реальная эмиссия через accrue (kind='bonus' — QR) считается в счётчике,
    // даже если reason — произвольная строка.
    await accrue(sql, tightCaps, { toId: acc.id, amount: 900, kind: "bonus", reason: "код ABC12345", ref: null, actorId: null, opId: "real-qr-bonus" }, T0);
    const over = await accrue(sql, tightCaps, { toId: acc.id, amount: 200, kind: "accrual", reason: "x", ref: null, actorId: null, opId: "op-over" }, T0);
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.reason).toContain("Исчерпан сезонный лимит эмиссии");

    // F-040: начисление с reason='тестовое начисление' больше НЕ обходит кап —
    // kind='bonus' считается независимо от reason.
    const bypass = await accrue(sql, { ...caps, capSeason: 100000, capMonth: 2_000_000, capDay: 2_000_000 }, { toId: acc.id, amount: 5, kind: "bonus", reason: "тестовое начисление", ref: null, actorId: null, opId: "op-bypass" }, T0);
    expect(bypass.ok).toBe(true);
    expect((await sql.all<{ total: number }>("SELECT total FROM season_counter WHERE id = 1"))[0]!.total).toBe(915);
  });

  it("положительная и отрицательная, с записью в аудит", async () => {
    const { sql, a } = await setup();
    const owner = await register(sql, DEFAULT_SETTINGS, seededRand(7), { tgId: 9, nick: "O", tgUsername: "o" }, T0);
    await accrue(sql, caps, { toId: a.id, amount: 100, kind: "accrual", reason: "старт", ref: null, actorId: null, opId: "op0" }, T0);

    const plus = await correct(sql, caps, { accountId: a.id, amount: 20, reason: "ошибка начисления", actorId: owner.id, opId: "c1" }, T0);
    expect(plus.ok).toBe(true);
    const minus = await correct(sql, caps, { accountId: a.id, amount: -30, reason: "лишнее", actorId: owner.id, opId: "c2" }, T0);
    expect(minus.ok).toBe(true);
    expect(await balanceOf(sql, a.id)).toBe(90);

    const auditRows = await sql.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action = 'correction' ORDER BY id");
    expect(auditRows).toHaveLength(2);
    expect(auditRows[0]!.detail).toContain("+20");
    expect(auditRows[1]!.detail).toContain("-30");
  });

  it("списание корректировкой больше баланса отклоняется", async () => {
    const { sql, a } = await setup();
    const r = await correct(sql, caps, { accountId: a.id, amount: -10, reason: "x", actorId: 1, opId: "c1" }, T0);
    expect(r).toEqual({ ok: false, reason: "Недостаточно витов для списания корректировкой" });
  });
});

describe("удаление аккаунта", () => {
  it("остаток сгорает, персональные поля обнулены, журнал цел", async () => {
    const { sql, a } = await setup();
    const burn = await systemAccountId(sql, "burn");
    await accrue(sql, caps, { toId: a.id, amount: 77, kind: "accrual", reason: "старт", ref: null, actorId: null, opId: "op0" }, T0);

    const burned = await deleteAccount(sql, a.id, burn, { burnOnDelete: 1 }, T0 + 10);
    expect(burned).toBe(77);

    const rows = await sql.all<{ tg_id: number | null; login: string | null; nick: string | null; deleted_at: number | null }>(
      "SELECT tg_id, login, nick, deleted_at FROM accounts WHERE id = ?",
      a.id,
    );
    expect(rows[0]!.tg_id).toBeNull();
    expect(rows[0]!.login).toBeNull();
    expect(rows[0]!.nick).toBeNull();
    expect(rows[0]!.deleted_at).toBe(T0 + 10);

    // строки журнала остались
    const ledger = await sql.all<{ id: number }>("SELECT id FROM ledger");
    expect(ledger.length).toBeGreaterThan(0);
    // сгоревшие виты ушли на счёт burn
    expect(await balanceOf(sql, burn)).toBe(77);
    expect(await integrityCheck(sql)).toEqual([]);
  });
});

describe("логины", () => {
  it("формат: 6 символов, алфавит без похожих знаков", async () => {
    const { sql } = await setup();
    const rand = seededRand(1234);
    for (let i = 0; i < 50; i++) {
      const acc = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1000 + i, nick: `u${i}`, tgUsername: null }, T0);
      expect(acc.login).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    }
  });

  it("уникальность на 2000 генераций", async () => {
    const { sql } = await setup();
    const rand = seededRand(99);
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const acc = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 5000 + i, nick: `u${i}`, tgUsername: null }, T0);
      expect(seen.has(acc.login!)).toBe(false);
      seen.add(acc.login!);
    }
  });

  it("поиск по логину регистронезависим", async () => {
    const { sql, a } = await setup();
    const found = await findByLogin(sql, a.login!.toLowerCase());
    expect(found?.id).toBe(a.id);
  });
});

describe("сверка целостности", () => {
  it("ловит расхождение между журналом и кэшем баланса", async () => {
    const { sql, a } = await setup();
    // запись в журнал есть (+50), а кэш двинут только на +30
    await sql.run(
      "INSERT INTO ledger (ts, kind, from_id, to_id, amount, reason, ref, actor_id, op_id) VALUES (?, 'bonus', NULL, ?, ?, 'расхождение', NULL, ?, ?)",
      T0, a.id, 50, a.id, "integ-mismatch",
    );
    await sql.run("UPDATE balances SET balance = balance + 30 WHERE account_id = ?", a.id);

    expect(await integrityCheck(sql)).toEqual([{ account_id: a.id, journal: 50, cached: 30 }]);
  });

  it("аккаунт с записями журнала, но без строки balances: cached = 0", async () => {
    const { sql, a } = await setup();
    await sql.run(
      "INSERT INTO ledger (ts, kind, from_id, to_id, amount, reason, ref, actor_id, op_id) VALUES (?, 'bonus', NULL, ?, ?, 'без кэша', NULL, ?, ?)",
      T0, a.id, 40, a.id, "integ-no-balance-row",
    );
    await sql.run("DELETE FROM balances WHERE account_id = ?", a.id);

    expect(await integrityCheck(sql)).toEqual([{ account_id: a.id, journal: 40, cached: 0 }]);
  });

  it("при полном соответствии возвращает пустой массив", async () => {
    const { sql, a, b } = await setup();
    await accrue(sql, caps, { toId: a.id, amount: 100, kind: "accrual", reason: "старт", ref: null, actorId: null, opId: "op0" }, T0);
    await accrue(sql, caps, { toId: b.id, amount: 25, kind: "bonus", reason: "код", ref: null, actorId: null, opId: "op1" }, T0);
    expect(await integrityCheck(sql)).toEqual([]);
  });

  it("перевод между двумя аккаунтами не даёт ложных расхождений", async () => {
    const { sql, a, b } = await setup();
    await accrue(sql, caps, { toId: a.id, amount: 100, kind: "accrual", reason: "старт", ref: null, actorId: null, opId: "op0" }, T0);
    await transfer(sql, { fromId: a.id, toId: b.id, amount: 35 }, "op1", T0);
    await transfer(sql, { fromId: b.id, toId: a.id, amount: 10 }, "op2", T0);
    await transfer(sql, { fromId: a.id, toId: b.id, amount: 5 }, "op3", T0);
    expect(await balanceOf(sql, a.id)).toBe(70);
    expect(await balanceOf(sql, b.id)).toBe(30);
    expect(await integrityCheck(sql)).toEqual([]);
  });
});
