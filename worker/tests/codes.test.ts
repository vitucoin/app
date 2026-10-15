import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { ensureSystemAccounts, register } from "../src/domain/accounts";
import { createCode, activateCode } from "../src/domain/codes";
import { balanceOf } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";

const opts = {
  capMonth: DEFAULT_SETTINGS.capMonth,
  capDay: DEFAULT_SETTINGS.capDay,
  capSeason: DEFAULT_SETTINGS.capSeason,
  qrOldPercent: DEFAULT_SETTINGS.qrOldPercent,
  qrUsesPerAccount: DEFAULT_SETTINGS.qrUsesPerAccount,
  qrNewUserHours: DEFAULT_SETTINGS.qrNewUserHours,
};

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(42);
  const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "O", tgUsername: "o" }, T0 - 100000);
  const a = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1, nick: "A", tgUsername: "a" }, T0);
  const b = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 2, nick: "B", tgUsername: "b" }, T0);
  return { sql, rand, owner, a, b };
}

describe("промокоды и QR", () => {
  it("гонка за последнюю активацию: начислили ровно одному", async () => {
    const { sql, rand, owner, a, b } = await setup();
    const code = await createCode(sql, rand, { kind: "promo", value: 100, maxActivations: 1, hours: 24, label: "тест", createdBy: owner.id }, T0);

    const r1 = await activateCode(sql, opts, { code: code.code, accountId: a.id, accountCreatedAt: a.created_at, opId: "op-a" }, T0 + 10);
    const r2 = await activateCode(sql, opts, { code: code.code, accountId: b.id, accountCreatedAt: b.created_at, opId: "op-b" }, T0 + 10);

    const oks = [r1, r2].filter((r) => r.ok).length;
    expect(oks).toBe(1);
    const total = (await balanceOf(sql, a.id)) + (await balanceOf(sql, b.id));
    expect(total).toBe(100);
  });

  it("повторная активация тем же человеком: отказ, начисления нет", async () => {
    const { sql, rand, owner, a } = await setup();
    const code = await createCode(sql, rand, { kind: "promo", value: 50, maxActivations: 10, hours: 24, label: null, createdBy: owner.id }, T0);
    const first = await activateCode(sql, opts, { code: code.code, accountId: a.id, accountCreatedAt: a.created_at, opId: "op1" }, T0 + 10);
    expect(first.ok).toBe(true);
    const second = await activateCode(sql, opts, { code: code.code, accountId: a.id, accountCreatedAt: a.created_at, opId: "op2" }, T0 + 20);
    expect(second).toEqual({ ok: false, reason: "Этот код уже активирован вами" });
    expect(await balanceOf(sql, a.id)).toBe(50);
  });

  it("истёкший код не начисляет", async () => {
    const { sql, rand, owner, a } = await setup();
    const code = await createCode(sql, rand, { kind: "promo", value: 50, maxActivations: 10, hours: 1, label: null, createdBy: owner.id }, T0);
    const r = await activateCode(sql, opts, { code: code.code, accountId: a.id, accountCreatedAt: a.created_at, opId: "op1" }, T0 + 7200);
    expect(r).toEqual({ ok: false, reason: "Код исчерпан, истёк или не существует" });
    expect(await balanceOf(sql, a.id)).toBe(0);
  });

  it("исчерпанный код не начисляет", async () => {
    const { sql, rand, owner, a, b } = await setup();
    const code = await createCode(sql, rand, { kind: "promo", value: 50, maxActivations: 1, hours: 24, label: null, createdBy: owner.id }, T0);
    await activateCode(sql, opts, { code: code.code, accountId: a.id, accountCreatedAt: a.created_at, opId: "op1" }, T0 + 10);
    const r = await activateCode(sql, opts, { code: code.code, accountId: b.id, accountCreatedAt: b.created_at, opId: "op2" }, T0 + 20);
    expect(r.ok).toBe(false);
  });

  it("кап: начисления нет, код не сгорает", async () => {
    const { sql, rand, owner, a } = await setup();
    const code = await createCode(sql, rand, { kind: "promo", value: 200, maxActivations: 10, hours: 24, label: null, createdBy: owner.id }, T0);
    const r = await activateCode(sql, { ...opts, capDay: 100 }, { code: code.code, accountId: a.id, accountCreatedAt: a.created_at, opId: "op1" }, T0 + 10);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("Исчерпан суточный лимит начисления");
    const rows = await sql.all<{ used_count: number }>("SELECT used_count FROM codes WHERE id = ?", code.id);
    expect(rows[0]!.used_count).toBe(0);
  });

  it("QR: новому — полное значение, зарегистрированному — доля по настройке", async () => {
    const { sql, rand, owner, a, b } = await setup();
    const code = await createCode(sql, rand, { kind: "qr", value: 100, maxActivations: 10, hours: 24, label: "стенд", createdBy: owner.id }, T0);

    // a зарегистрирован только что и ещё ничего не активировал → новый
    const r1 = await activateCode(sql, opts, { code: code.code, accountId: a.id, accountCreatedAt: a.created_at, opId: "op1" }, T0 + 10);
    expect(r1).toEqual({ ok: true, amount: 100, isNewUser: true });

    // b зарегистрирован за 27+ часов до активации (создан давно), активация внутри срока кода
    const r2 = await activateCode(sql, opts, { code: code.code, accountId: b.id, accountCreatedAt: b.created_at - 100000, opId: "op2" }, T0 + 100);
    expect(r2).toEqual({ ok: true, amount: 65, isNewUser: false });
  });

  it("лимит активаций QR на человека за сезон", async () => {
    const { sql, rand, owner, a } = await setup();
    const small = { ...opts, qrUsesPerAccount: 2 };
    for (let i = 0; i < 2; i++) {
      const code = await createCode(sql, rand, { kind: "qr", value: 10, maxActivations: 10, hours: 24, label: null, createdBy: owner.id }, T0);
      const r = await activateCode(sql, small, { code: code.code, accountId: a.id, accountCreatedAt: a.created_at, opId: `op${i}` }, T0 + 10 + i);
      expect(r.ok).toBe(true);
    }
    const code3 = await createCode(sql, rand, { kind: "qr", value: 10, maxActivations: 10, hours: 24, label: null, createdBy: owner.id }, T0);
    const r3 = await activateCode(sql, small, { code: code3.code, accountId: a.id, accountCreatedAt: a.created_at, opId: "op3" }, T0 + 40);
    expect(r3).toEqual({ ok: false, reason: "Лимит активаций QR на сезон исчерпан" });
  });
});
