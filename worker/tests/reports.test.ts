import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { ensureSystemAccounts, register } from "../src/domain/accounts";
import { createReport, answerReport, listReports, reportByNumber } from "../src/domain/reports";
import { DEFAULT_SETTINGS } from "../src/settings";

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(11);
  const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "O", tgUsername: "o" }, T0);
  const u = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1, nick: "U", tgUsername: "u" }, T0);
  return { sql, owner, u };
}

describe("жалобы", () => {
  it("создаётся с номером и тэгом, ответ меняет статус", async () => {
    const { sql, owner, u } = await setup();
    const rep = await createReport(sql, { accountId: u.id, tag: "перевод", text: "перевод завис", refKind: "ledger", refId: 5 }, T0);
    expect(rep.number).toMatch(/^R-\d{6}$/);
    expect(rep.status).toBe("new");

    const answered = await answerReport(sql, { reportId: rep.id, answer: "проверили, всё в порядке", byId: owner.id }, T0 + 60);
    expect(answered.status).toBe("answered");
    expect(answered.answered_by).toBe(owner.id);

    const byNum = await reportByNumber(sql, rep.number);
    expect(byNum?.status).toBe("answered");

    const news = await listReports(sql, "new");
    expect(news).toHaveLength(0);
  });

  it("без тэга не принимается", async () => {
    const { sql, u } = await setup();
    await expect(createReport(sql, { accountId: u.id, tag: "", text: "текст", refKind: null, refId: null }, T0)).rejects.toThrow(/тэг/);
  });

  it("номера не повторяются", async () => {
    const { sql, u } = await setup();
    const nums = new Set<string>();
    for (let i = 0; i < 25; i++) {
      const rep = await createReport(sql, { accountId: u.id, tag: "другое", text: `т${i}`, refKind: null, refId: null }, T0 + i);
      expect(nums.has(rep.number)).toBe(false);
      nums.add(rep.number);
    }
  });
});
