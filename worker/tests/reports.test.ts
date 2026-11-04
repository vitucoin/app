import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { ensureSystemAccounts, register } from "../src/domain/accounts";
import { createReport, answerReport, listReports, reportByNumber, claimReport, closeReport, listOpenReports } from "../src/domain/reports";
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

  it("атомарно берётся в работу только одним админом", async () => {
    const { sql, owner, u } = await setup();
    const second = await register(sql, DEFAULT_SETTINGS, seededRand(12), { tgId: 2, nick: "A", tgUsername: "a" }, T0);
    await sql.run("UPDATE accounts SET role = 'admin' WHERE id = ?", second.id);
    const rep = await createReport(sql, { accountId: u.id, tag: "ошибка", text: "сломалось", refKind: null, refId: null }, T0);
    expect((await claimReport(sql, rep.id, owner.id, T0 + 1)).status).toBe("in_progress");
    await expect(claimReport(sql, rep.id, second.id, T0 + 2)).rejects.toThrow(/уже/);
  });

  it("список возвращает жалобы в порядке свежести", async () => {
    const { sql, u } = await setup();
    const a = await createReport(sql, { accountId: u.id, tag: "перевод", text: "первая", refKind: null, refId: null }, T0);
    const b = await createReport(sql, { accountId: u.id, tag: "ошибка", text: "вторая", refKind: null, refId: null }, T0 + 1);
    const c = await createReport(sql, { accountId: u.id, tag: "другое", text: "третья", refKind: null, refId: null }, T0 + 2);
    const news = await listReports(sql, "new");
    expect(news).toHaveLength(3);
    expect(news[0]!.id).toBe(c.id);
    expect(news[1]!.id).toBe(b.id);
    expect(news[2]!.id).toBe(a.id);
  });

  it("пагинация режет список по страницам", async () => {
    const { sql, u } = await setup();
    for (let i = 0; i < 3; i++) {
      await createReport(sql, { accountId: u.id, tag: "другое", text: `т${i}`, refKind: null, refId: null }, T0 + i);
    }
    const page0 = await listReports(sql, "new", null, 0, 2);
    expect(page0).toHaveLength(2);
    const page1 = await listReports(sql, "new", null, 1, 2);
    expect(page1).toHaveLength(1);
    expect(page1[0]!.id).toBe(page0[1]!.id - 1);
  });

  it("фильтр по тэгу отдаёт только жалобы с этим тэгом", async () => {
    const { sql, u } = await setup();
    await createReport(sql, { accountId: u.id, tag: "перевод", text: "завис перевод", refKind: null, refId: null }, T0);
    await createReport(sql, { accountId: u.id, tag: "ошибка", text: "сломалось", refKind: null, refId: null }, T0 + 1);
    const tagged = await listReports(sql, "new", "перевод");
    expect(tagged).toHaveLength(1);
    expect(tagged[0]!.tag).toBe("перевод");
  });

  it("фильтр по статусу не отдаёт отвеченные в выборке new", async () => {
    const { sql, owner, u } = await setup();
    const rep = await createReport(sql, { accountId: u.id, tag: "ошибка", text: "сломалось", refKind: null, refId: null }, T0);
    await createReport(sql, { accountId: u.id, tag: "другое", text: "вопрос", refKind: null, refId: null }, T0 + 1);
    await answerReport(sql, { reportId: rep.id, answer: "готово", byId: owner.id }, T0 + 2);
    const news = await listReports(sql, "new");
    expect(news).toHaveLength(1);
    expect(news.some((r) => r.id === rep.id)).toBe(false);
    const answered = await listReports(sql, "answered");
    expect(answered).toHaveLength(1);
    expect(answered[0]!.id).toBe(rep.id);
  });

  it("закрытие сохраняет статус закрытым", async () => {
    const { sql, owner, u } = await setup();
    const rep = await createReport(sql, { accountId: u.id, tag: "другое", text: "вопрос", refKind: null, refId: null }, T0);
    await claimReport(sql, rep.id, owner.id, T0 + 1);
    const closed = await closeReport(sql, rep.id, owner.id, T0 + 2);
    expect(closed.status).toBe("closed");
  });

  it("очередь модерации держит взятые в работе и не отдаёт закрытые/отвеченные", async () => {
    const { sql, owner, u } = await setup();
    const a = await createReport(sql, { accountId: u.id, tag: "ошибка", text: "осталась новой", refKind: null, refId: null }, T0);
    const b = await createReport(sql, { accountId: u.id, tag: "перевод", text: "взята в работу", refKind: null, refId: null }, T0 + 1);
    const c = await createReport(sql, { accountId: u.id, tag: "другое", text: "будет закрыта", refKind: null, refId: null }, T0 + 2);
    await claimReport(sql, b.id, owner.id, T0 + 3);
    await closeReport(sql, c.id, owner.id, T0 + 4);
    const open = await listOpenReports(sql);
    expect(open.map((r) => r.id)).toEqual([b.id, a.id]);
    expect(open.map((r) => r.status)).toEqual(["in_progress", "new"]);
  });

  it("очередь модерации фильтрует по тэгу и листается", async () => {
    const { sql, u } = await setup();
    for (let i = 0; i < 3; i++) await createReport(sql, { accountId: u.id, tag: "перевод", text: `т${i}`, refKind: null, refId: null }, T0 + i);
    await createReport(sql, { accountId: u.id, tag: "ошибка", text: "не тот тэг", refKind: null, refId: null }, T0 + 10);
    const tagged = await listOpenReports(sql, "перевод", 0, 2);
    expect(tagged).toHaveLength(2);
    expect(tagged.every((r) => r.tag === "перевод")).toBe(true);
    const page1 = await listOpenReports(sql, "перевод", 1, 2);
    expect(page1).toHaveLength(1);
  });
});
