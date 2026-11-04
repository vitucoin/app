import { describe, expect, it } from "vitest";
import { Bot } from "grammy";
import { makeSql, seededRand, T0, makeFakeKv } from "./harness";
import { ensureSystemAccounts, register, setRole } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";
import { memFlagStore } from "../src/flags";
import { registerHandlers } from "../src/bot/handlers";
import { createMarketLot, moderateMarketLot, applyToMarketLot } from "../src/domain/market";
import { createReport, claimReport } from "../src/domain/reports";
import { createTask, submitTask } from "../src/domain/tasks";
import { d1WizardStore } from "../src/flags";

const TOKEN = "123456:TESTTOKEN";
const BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(71);
  const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "Owner", tgUsername: "owner" }, T0);
  await setRole(sql, owner.id, owner.id, "owner", 0, T0);
  const user = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1, nick: "User", tgUsername: "user" }, T0);
  const bot = new Bot(TOKEN, { botInfo: BOT_INFO as never });
  const sent: Array<{ chatId: unknown; text: string; reply_markup?: unknown }> = [];
  const edited: Array<{ chatId: unknown; text: string; reply_markup?: unknown }> = [];
  bot.api.config.use(((_prev: unknown, method: string, payload: Record<string, any>) => {
    if (method === "sendMessage") sent.push({ chatId: payload.chat_id, text: payload.text ?? "", reply_markup: payload.reply_markup });
    if (method === "editMessageText") edited.push({ chatId: payload.chat_id, text: payload.text ?? "", reply_markup: payload.reply_markup });
    return Promise.resolve({ ok: true, result: true });
  }) as never);
  registerHandlers(bot, { sql, flags: memFlagStore(), kv: makeFakeKv(() => T0), settings: { ...DEFAULT_SETTINGS }, rand, testMode: false });
  return { sql, owner, user, bot, sent, edited };
}

function cmd(updateId: number, tgId: number, text: string) {
  return { update_id: updateId, message: { message_id: updateId, date: T0, chat: { id: tgId, type: "private" }, from: { id: tgId, is_bot: false, first_name: "Test" }, text, entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } } as never;
}

function callback(updateId: number, tgId: number, data: string) {
  return { update_id: updateId, callback_query: { id: `cb${updateId}`, from: { id: tgId, is_bot: false, first_name: "Test" }, chat_instance: "x", data, message: { message_id: updateId, date: T0, chat: { id: tgId, type: "private" }, from: { id: 1, is_bot: true, first_name: "test" }, text: "x" } } } as never;
}

function text(updateId: number, tgId: number, body: string) {
  return { update_id: updateId, message: { message_id: updateId, date: T0, chat: { id: tgId, type: "private" }, from: { id: tgId, is_bot: false, first_name: "Test" }, text: body } } as never;
}

describe("админские очереди в боте", () => {
  it("вкладка жалоб показывает новые жалобы с кнопками открытия", async () => {
    const { sql, bot, owner, user, sent, edited } = await setup();
    await createReport(sql, { accountId: user.id, tag: "перевод", text: "Перевод пропал", refKind: null, refId: null }, T0);
    await bot.handleUpdate(cmd(1, owner.tg_id!, "/admin"));
    await bot.handleUpdate(callback(2, owner.tg_id!, "admin_queue:reports"));
    const list = edited[edited.length - 1]!;
    expect(list.text).toContain("R-000001");
    expect(JSON.stringify(list.reply_markup)).toContain("report:1");
  });

  it("взятая в работу жалоба остаётся в очереди и в карточке — к ней можно вернуться", async () => {
    const { sql, bot, owner, user, sent, edited } = await setup();
    await createReport(sql, { accountId: user.id, tag: "перевод", text: "Перевод пропал", refKind: null, refId: null }, T0);
    // Открыл карточку из очереди и взял в работу.
    await bot.handleUpdate(callback(1, owner.tg_id!, "admin_queue:reports"));
    await bot.handleUpdate(callback(2, owner.tg_id!, "report:1"));
    const card = sent[sent.length - 1]!;
    expect(JSON.stringify(card.reply_markup)).toContain("report_claim:1");
    await bot.handleUpdate(callback(3, owner.tg_id!, "report_claim:1"));
    // Карточка обновилась: «Взять в работу» исчез, «Ответить» и «К списку жалоб» остались.
    const claimedCard = edited[edited.length - 1]!;
    expect(claimedCard.text).toContain("в работе");
    expect(JSON.stringify(claimedCard.reply_markup)).not.toContain("report_claim:1");
    expect(JSON.stringify(claimedCard.reply_markup)).toContain("report_answer:1");
    expect(JSON.stringify(claimedCard.reply_markup)).toContain("reports:0:");
    // Вышел из меню жалоб и вернулся через /admin: жалоба всё ещё в списке, с пометкой.
    await bot.handleUpdate(cmd(4, owner.tg_id!, "/admin"));
    await bot.handleUpdate(callback(5, owner.tg_id!, "admin_queue:reports"));
    const queue = edited[edited.length - 1]!;
    expect(queue.text).toContain("R-000001");
    expect(queue.text).toContain("в работе");
    // Карточка из повторно открытого списка не предлагает взять в работу второй раз.
    await bot.handleUpdate(callback(6, owner.tg_id!, "report:1"));
    const card2 = sent[sent.length - 1]!;
    expect(card2.text).toContain("в работе");
    expect(JSON.stringify(card2.reply_markup)).not.toContain("report_claim:1");
  });

  it("список /reports: устаревшее сообщение обновляется кнопкой «Обновить»", async () => {
    const { sql, bot, owner, user, sent, edited } = await setup();
    await createReport(sql, { accountId: user.id, tag: "перевод", text: "завис", refKind: null, refId: null }, T0);
    // Список отрендерился, пока жалоба была новой.
    await bot.handleUpdate(cmd(1, owner.tg_id!, "/reports"));
    await bot.handleUpdate(callback(2, owner.tg_id!, "reports:0:"));
    const stale = edited[edited.length - 1]!;
    expect(stale.text).not.toContain("в работе");
    // Жалобу взяли в работу мимо списка (из карточки-уведомления).
    await claimReport(sql, 1, owner.id, T0 + 1);
    // Кнопка «Обновить» в том же сообщении перерисовывает его свежими данными.
    await bot.handleUpdate(callback(3, owner.tg_id!, "reports:0:"));
    const fresh = edited[edited.length - 1]!;
    expect(fresh.text).toContain("в работе");
  });

  it("вкладка «Задания рынка на модерации» показывает объявление с названием, ценой, автором и описанием", async () => {
    const { sql, bot, owner, user, edited } = await setup();
    await createMarketLot(sql, { authorId: user.id, title: "Сделать сайт", description: "Лендинг на три экрана", price: 300, proofRequired: true, ts: T0 });
    await bot.handleUpdate(callback(1, owner.tg_id!, "admin_queue:market_lots"));
    const list = edited[edited.length - 1]!;
    expect(list.text).toContain("Сделать сайт");
    expect(list.text).toContain("300 витов");
    expect(list.text).toContain(user.login!);
    expect(list.text).toContain("Лендинг на три экрана");
    expect(JSON.stringify(list.reply_markup)).toContain("market_mod:1:yes");
  });

  it("вкладка «Опубликованные задания рынка» показывает карточку с чтением, снятием и сообщением автору", async () => {
    const { sql, bot, owner, user, sent, edited } = await setup();
    const lot = await createMarketLot(sql, { authorId: user.id, title: "Уборка", description: "Кабинет 12", price: 50, proofRequired: false, ts: T0 });
    await moderateMarketLot(sql, { lotId: lot.id, moderatorId: owner.id, approve: true, reason: null, ts: T0 + 1 });
    await bot.handleUpdate(callback(1, owner.tg_id!, "admin_queue:market_published"));
    const list = edited[edited.length - 1]!;
    expect(list.text).toContain("Уборка");
    expect(JSON.stringify(list.reply_markup)).toContain("lot_view:1");
    await bot.handleUpdate(callback(2, owner.tg_id!, "lot_view:1"));
    const card = sent[sent.length - 1]!;
    expect(card.text).toContain("Кабинет 12");
    expect(JSON.stringify(card.reply_markup)).toContain("lot_close:1");
    expect(JSON.stringify(card.reply_markup)).toContain("lot_message:1");
    // Сообщение автору: мастер принимает текст и отправляет владельцу лота.
    await bot.handleUpdate(callback(3, owner.tg_id!, "lot_message:1"));
    await bot.handleUpdate(text(4, owner.tg_id!, "Уточните сроки"));
    const delivered = sent.find((m) => String(m.chatId) === String(user.tg_id) && m.text.includes("Уточните сроки"));
    expect(delivered).toBeDefined();
    expect(delivered!.text).toContain("Уборка");
  });

  it("снятие опубликованного задания закрывает его и уведомляет автора", async () => {
    const { sql, bot, owner, user, sent } = await setup();
    const lot = await createMarketLot(sql, { authorId: user.id, title: "Полив цветов", description: "Каждую неделю", price: 40, proofRequired: false, ts: T0 });
    await moderateMarketLot(sql, { lotId: lot.id, moderatorId: owner.id, approve: true, reason: null, ts: T0 + 1 });
    await bot.handleUpdate(callback(1, owner.tg_id!, "lot_close:1"));
    const rows = await sql.all<{ status: string }>("SELECT status FROM market_lots WHERE id = 1");
    expect(rows[0]).toEqual({ status: "closed" });
    expect(sent.some((m) => String(m.chatId) === String(user.tg_id) && m.text.includes("снято с публикации"))).toBe(true);
  });

  it("«Отклики на задания» показывают доказательство и логин участника", async () => {
    const { sql, bot, owner, user, edited } = await setup();
    const task = await createTask(sql, { small: [20, 50], medium: [50, 150], large: [150, 500] }, { title: "Афиша", description: null, price: 30, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    await submitTask(sql, { taskId: task.id, accountId: user.id, proofFileId: null, comment: "сделал" }, T0 + 1);
    await bot.handleUpdate(callback(1, owner.tg_id!, "admin_queue:task_submissions"));
    const list = edited[edited.length - 1]!;
    expect(list.text).toContain("Афиша");
    expect(list.text).toContain(user.login!);
    expect(list.text).toContain("сделал");
    expect(JSON.stringify(list.reply_markup)).toContain("task:approve:1");
  });
});

describe("d1WizardStore", () => {
  // d1WizardStore использует db.prepare напрямую (без withSession).
  function fakeD1() {
    const rows = new Map<number, { state: string; expires_at: number }>();
    return {
      rows,
      prepare(q: string) {
        let params: unknown[] = [];
        return {
          bind(...p: unknown[]) { params = p; return this; },
          async first() { return rows.get(params[0] as number) ?? null; },
          async run() {
            if (q.startsWith("INSERT")) rows.set(params[0] as number, { state: params[1] as string, expires_at: params[2] as number });
            if (q.startsWith("DELETE")) rows.delete(params[0] as number);
            return { success: true };
          },
        };
      },
    } as unknown as D1Database & { rows: Map<number, { state: string; expires_at: number }> };
  }

  it("сохраняет и читает состояние, истёкшее — отдаёт null", async () => {
    let now = 1000;
    const db = fakeD1();
    const store = d1WizardStore(db, () => now);
    const state = { kind: "task" as const, step: 3, data: { title: "X" } };
    await store.put(55, state, 900);
    expect(await store.get(55)).toEqual(state);
    now = 1000 + 901;
    expect(await store.get(55)).toBeNull();
  });

  it("put перезаписывает состояние, delete удаляет", async () => {
    const db = fakeD1();
    const store = d1WizardStore(db, () => 5000);
    await store.put(7, { kind: "send", step: 0, data: {} });
    await store.put(7, { kind: "send", step: 1, data: { login: "ABC123" } });
    expect(await store.get(7)).toEqual({ kind: "send", step: 1, data: { login: "ABC123" } });
    await store.delete(7);
    expect(await store.get(7)).toBeNull();
  });
});
