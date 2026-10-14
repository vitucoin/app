import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { deleteAccount, ensureSystemAccounts, register, setNick, systemAccountId } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const acc = await register(sql, DEFAULT_SETTINGS, seededRand(5), { tgId: 1, nick: "Старое", tgUsername: "u" }, T0);
  return { sql, acc };
}

describe("setNick", () => {
  it("меняет имя и пишет аудит", async () => {
    const { sql, acc } = await setup();
    const r = await setNick(sql, { accountId: acc.id, nick: "Новое", actorId: acc.id, ts: T0 + 1 });
    expect(r).toEqual({ ok: true });
    const rows = await sql.all<{ nick: string }>("SELECT nick FROM accounts WHERE id = ?", acc.id);
    expect(rows[0]!.nick).toBe("Новое");
    const auditRows = await sql.all<{ action: string; detail: string; target_id: number }>(
      "SELECT action, detail, target_id FROM audit_log WHERE action = 'nick_change'",
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]!.detail).toBe("Новое");
    expect(auditRows[0]!.target_id).toBe(acc.id);
  });

  it("имя обрезается по краям", async () => {
    const { sql, acc } = await setup();
    const r = await setNick(sql, { accountId: acc.id, nick: "  Обрезанное  ", actorId: acc.id, ts: T0 });
    expect(r).toEqual({ ok: true });
    const rows = await sql.all<{ nick: string }>("SELECT nick FROM accounts WHERE id = ?", acc.id);
    expect(rows[0]!.nick).toBe("Обрезанное");
  });

  it("пустое имя (в том числе из пробелов) — отказ", async () => {
    const { sql, acc } = await setup();
    const r = await setNick(sql, { accountId: acc.id, nick: "   ", actorId: acc.id, ts: T0 });
    expect(r).toEqual({ ok: false, reason: "Имя не может быть пустым" });
    const rows = await sql.all<{ nick: string }>("SELECT nick FROM accounts WHERE id = ?", acc.id);
    expect(rows[0]!.nick).toBe("Старое");
  });

  it("длинное имя (>64) — отказ", async () => {
    const { sql, acc } = await setup();
    const r = await setNick(sql, { accountId: acc.id, nick: "д".repeat(65), actorId: acc.id, ts: T0 });
    expect(r).toEqual({ ok: false, reason: "Имя слишком длинное (максимум 64 символа)" });
    // ровно 64 — проходит
    const ok = await setNick(sql, { accountId: acc.id, nick: "д".repeat(64), actorId: acc.id, ts: T0 });
    expect(ok).toEqual({ ok: true });
  });

  it("несуществующий аккаунт — отказ", async () => {
    const { sql } = await setup();
    const r = await setNick(sql, { accountId: 9999, nick: "Кто", actorId: 1, ts: T0 });
    expect(r).toEqual({ ok: false, reason: "Участник не найден" });
  });

  it("удалённый аккаунт — отказ", async () => {
    const { sql, acc } = await setup();
    const burn = await systemAccountId(sql, "burn");
    await deleteAccount(sql, acc.id, burn, { burnOnDelete: 1 }, T0 + 5);
    const r = await setNick(sql, { accountId: acc.id, nick: "Воскрес", actorId: acc.id, ts: T0 + 6 });
    expect(r).toEqual({ ok: false, reason: "Участник не найден" });
  });

  it("логин после смены имени не меняется", async () => {
    const { sql, acc } = await setup();
    const before = await sql.all<{ login: string | null }>("SELECT login FROM accounts WHERE id = ?", acc.id);
    await setNick(sql, { accountId: acc.id, nick: "Другое", actorId: acc.id, ts: T0 });
    await setNick(sql, { accountId: acc.id, nick: "Третье", actorId: acc.id, ts: T0 + 1 });
    const after = await sql.all<{ login: string | null; tg_id: number | null }>("SELECT login, tg_id FROM accounts WHERE id = ?", acc.id);
    expect(after[0]!.login).toBe(before[0]!.login);
    expect(after[0]!.login).toBe(acc.login);
    expect(after[0]!.tg_id).toBe(acc.tg_id);
  });
});
