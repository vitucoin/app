import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { register } from "../src/domain/accounts";
import { getProfile, rateSchool } from "../src/domain/profiles";
import { DEFAULT_SETTINGS } from "../src/settings";

describe("профиль и школьная репутация", () => {
  it("показывает логин и среднюю оценку, оценку можно менять не чаще недели", async () => {
    const sql = makeSql();
    const a = await register(sql, DEFAULT_SETTINGS, seededRand(1), { tgId: 1, nick: "A", tgUsername: "aa" }, T0);
    const b = await register(sql, DEFAULT_SETTINGS, seededRand(2), { tgId: 2, nick: "B", tgUsername: "bb" }, T0);
    expect((await getProfile(sql, b.id)).login).toBe(b.login);
    await expect(rateSchool(sql, { raterId: a.id, targetId: b.id, score: 5, comment: "добрый", ts: T0 })).resolves.toEqual({ ok: true });
    expect((await getProfile(sql, b.id)).school_reputation).toEqual({ average: 5, count: 1 });
    await expect(rateSchool(sql, { raterId: a.id, targetId: b.id, score: 1, comment: null, ts: T0 + 6 * 86400 })).resolves.toEqual({ ok: false, reason: "оценку можно менять не чаще одного раза в неделю" });
    await expect(rateSchool(sql, { raterId: a.id, targetId: b.id, score: 1, comment: null, ts: T0 + 7 * 86400 })).resolves.toEqual({ ok: true });
    expect((await getProfile(sql, b.id)).school_reputation.average).toBe(1);
  });

  it("запрещает оценивать себя и повторно создавать оценку", async () => {
    const sql = makeSql();
    const a = await register(sql, DEFAULT_SETTINGS, seededRand(3), { tgId: 3, nick: "A", tgUsername: null }, T0);
    await expect(rateSchool(sql, { raterId: a.id, targetId: a.id, score: 4, comment: null, ts: T0 })).resolves.toEqual({ ok: false, reason: "нельзя оценить самого себя" });
    await expect(rateSchool(sql, { raterId: a.id, targetId: 999, score: 4, comment: null, ts: T0 })).resolves.toEqual({ ok: false, reason: "участник не найден" });
  });
});
