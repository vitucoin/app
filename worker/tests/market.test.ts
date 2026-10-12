import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { register } from "../src/domain/accounts";
import { createMarketLot, listMarketLots, moderateMarketLot } from "../src/domain/market";
import { DEFAULT_SETTINGS } from "../src/settings";

describe("модерация рынка заданий", () => {
  it("скрывает новое объявление до одобрения и публикует после него", async () => {
    const sql = makeSql();
    const author = await register(sql, DEFAULT_SETTINGS, seededRand(1), { tgId: 1, nick: "A", tgUsername: null }, T0);
    const moderator = await register(sql, DEFAULT_SETTINGS, seededRand(2), { tgId: 2, nick: "M", tgUsername: null }, T0);
    const lot = await createMarketLot(sql, { authorId: author.id, title: "Помочь с задачей", description: "Нужно решить пример", price: 100, proofRequired: true, ts: T0 });
    expect(await listMarketLots(sql)).toHaveLength(0);
    expect(await moderateMarketLot(sql, { lotId: lot.id, moderatorId: moderator.id, approve: true, reason: null, ts: T0 + 1 })).toEqual({ ok: true });
    expect((await listMarketLots(sql))[0]!.id).toBe(lot.id);
  });

  it("отклонение объявления требует причину", async () => {
    const sql = makeSql();
    const author = await register(sql, DEFAULT_SETTINGS, seededRand(3), { tgId: 3, nick: "A", tgUsername: null }, T0);
    const moderator = await register(sql, DEFAULT_SETTINGS, seededRand(4), { tgId: 4, nick: "M", tgUsername: null }, T0);
    const lot = await createMarketLot(sql, { authorId: author.id, title: "x", description: "y", price: 10, proofRequired: false, ts: T0 });
    await expect(moderateMarketLot(sql, { lotId: lot.id, moderatorId: moderator.id, approve: false, reason: null, ts: T0 + 1 })).rejects.toThrow(/причина/);
    expect(await moderateMarketLot(sql, { lotId: lot.id, moderatorId: moderator.id, approve: false, reason: "недостаточно описания", ts: T0 + 1 })).toEqual({ ok: true });
  });
});
