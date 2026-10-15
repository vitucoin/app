import { describe, expect, it } from "vitest";
import { Bot } from "grammy";
import { makeSql, seededRand, T0, makeFakeKv } from "./harness";
import { ensureSystemAccounts, register, setRole, balanceOf } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";
import { memFlagStore } from "../src/flags";
import { registerHandlers } from "../src/bot/handlers";
import { createCode, deleteCode, activateCode } from "../src/domain/codes";
import { accrue } from "../src/domain/money";
import { createTask, submitTask } from "../src/domain/tasks";
import { createMarketLot, moderateMarketLot, applyToMarketLot } from "../src/domain/market";

const TOKEN = "123456:TESTTOKEN";
const BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

interface Sent { chatId: unknown; text: string; reply_markup?: unknown }

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(17);
  const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "Owner", tgUsername: "owner" }, T0);
  await setRole(sql, owner.id, owner.id, "owner", 0, T0);
  const admin = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 8, nick: "Admin", tgUsername: "admin" }, T0);
  await setRole(sql, owner.id, admin.id, "admin", 0, T0);
  const user = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1, nick: "User", tgUsername: "user" }, T0);
  const user2 = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 2, nick: "User2", tgUsername: "user2" }, T0);
  const flags = memFlagStore();
  const bot = new Bot(TOKEN, { botInfo: BOT_INFO as never });
  const sent: Sent[] = [];
  const edited: Sent[] = [];
  const answers: string[] = [];
  bot.api.config.use(((prev: (method: string, payload: Record<string, any>, signal?: AbortSignal) => Promise<unknown>, method: string, payload: Record<string, any>) => {
    if (method === "sendMessage") sent.push({ chatId: payload.chat_id, text: payload.text ?? "", reply_markup: payload.reply_markup });
    if (method === "editMessageText") edited.push({ chatId: payload.chat_id, text: payload.text ?? "", reply_markup: payload.reply_markup });
    if (method === "answerCallbackQuery") answers.push(String(payload.text ?? ""));
    return Promise.resolve({ ok: true, result: true });
  }) as never);
  registerHandlers(bot, { sql, flags, kv: makeFakeKv(() => T0), settings: { ...DEFAULT_SETTINGS }, rand, testMode: false });
  return { sql, rand, owner, admin, user, user2, flags, bot, sent, edited, answers };
}

function message(updateId: number, tgId: number, text: string) {
  return { update_id: updateId, message: { message_id: updateId, date: T0, chat: { id: tgId, type: "private" }, from: { id: tgId, is_bot: false, first_name: "Test" }, text } } as never;
}

function callback(updateId: number, tgId: number, data: string) {
  return { update_id: updateId, callback_query: { id: `cb${updateId}`, from: { id: tgId, is_bot: false, first_name: "Test" }, chat_instance: "x", data, message: { message_id: updateId, date: T0, chat: { id: tgId, type: "private" }, from: { id: 1, is_bot: true, first_name: "test" }, text: "x" } } } as never;
}

const bigCaps = { capMonth: 100000, capDay: 100000, capSeason: 1000000, qrOldPercent: 65, qrUsesPerAccount: 5, qrNewUserHours: 24 };

describe("удаление кодов", () => {
  it("неиспользованный код: деактивация и сжигание неиспользованных активаций", async () => {
    const { sql, rand, owner } = await setup();
    const code = await createCode(sql, rand, { kind: "promo", value: 100, maxActivations: 3, hours: 24, label: null, createdBy: owner.id }, T0);
    const r = await deleteCode(sql, { codeId: code.id, actorId: owner.id }, T0 + 5);
    expect(r).toEqual({ ok: true, burned: 300 });
    const rows = await sql.all<{ active: number }>("SELECT active FROM codes WHERE id = ?", code.id);
    expect(rows[0]!.active).toBe(0);
    const burn = await sql.all<{ amount: number; kind: string }>("SELECT kind, amount FROM ledger WHERE ref = ?", `code:${code.id}`);
    expect(burn).toEqual([{ kind: "burn", amount: 300 }]);
    const auditRows = await sql.all<{ detail: string; detail_json: string | null }>("SELECT detail, detail_json FROM audit_log WHERE action = 'code_delete'");
    expect(auditRows).toHaveLength(1);
    expect(JSON.parse(auditRows[0]!.detail_json!)).toMatchObject({ burned: 300 });
  });

  it("частично использованный код: сгорает только неиспользованное, выданные виты целы", async () => {
    const { sql, rand, owner, user } = await setup();
    const code = await createCode(sql, rand, { kind: "promo", value: 100, maxActivations: 3, hours: 24, label: null, createdBy: owner.id }, T0);
    const act = await activateCode(sql, bigCaps, { code: code.code, accountId: user.id, accountCreatedAt: user.created_at - 100000, opId: "act1" }, T0 + 1);
    expect(act.ok).toBe(true);
    const before = await balanceOf(sql, user.id);
    const r = await deleteCode(sql, { codeId: code.id, actorId: owner.id }, T0 + 5);
    expect(r).toEqual({ ok: true, burned: 200 });
    expect(await balanceOf(sql, user.id)).toBe(before);
    const acts = await sql.all("SELECT id FROM code_activations WHERE code_id = ?", code.id);
    expect(acts).toHaveLength(1);
  });

  it("повторное удаление отклоняется", async () => {
    const { sql, rand, owner } = await setup();
    const code = await createCode(sql, rand, { kind: "promo", value: 10, maxActivations: 1, hours: 24, label: null, createdBy: owner.id }, T0);
    await deleteCode(sql, { codeId: code.id, actorId: owner.id }, T0 + 5);
    const second = await deleteCode(sql, { codeId: code.id, actorId: owner.id }, T0 + 6);
    expect(second).toEqual({ ok: false, reason: "Код уже удалён" });
  });
});

describe("история по страницам", () => {
  it("шесть операций на страницу, листание и обновление кнопками", async () => {
    const { sql, bot, user, sent, edited } = await setup();
    for (let i = 0; i < 8; i++) {
      await accrue(sql, { capMonth: 100000, capDay: 100000, capSeason: 1000000 }, { toId: user.id, amount: 10 + i, kind: "accrual", reason: `оп ${i}`, ref: null, actorId: null, opId: `h${i}` }, T0 + i);
    }
    await bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: T0, chat: { id: user.tg_id!, type: "private" }, from: { id: user.tg_id!, is_bot: false, first_name: "Test" }, text: "/history", entities: [{ type: "bot_command", offset: 0, length: 8 }] } } as never);
    const first = sent.at(-1)!;
    expect(first.text).toContain("страница 1");
    expect(first.text.split("\n").length).toBe(7); // заголовок + 6 операций
    expect(JSON.stringify(first.reply_markup)).toContain("hist:1");
    // время операции присутствует в строке истории
    expect(first.text).toMatch(/\d{2}\.\d{2}\.\d{4},? \d{2}:\d{2}/);

    await bot.handleUpdate(callback(2, user.tg_id!, "hist:1"));
    const second = edited.at(-1)!;
    expect(second.text).toContain("страница 2");
    expect(second.text.split("\n").length).toBe(3); // заголовок + 2 операции
  });
});

describe("очереди админа: страницы и обновление на месте", () => {
  it("одобрение отклика из очереди обновляет то же сообщение, а не шлёт новое", async () => {
    const { sql, bot, admin, owner, user, sent, edited } = await setup();
    const task = await createTask(sql, { small: [20, 50], medium: [50, 150], large: [150, 500] }, { title: "Афиша", description: null, price: 40, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    const sub = await submitTask(sql, { taskId: task.id, accountId: user.id, proofFileId: null, comment: "готово" }, T0 + 1);
    expect(sub.ok).toBe(true);
    const before = sent.length;
    await bot.handleUpdate(callback(10, admin.tg_id!, `task:approve:${sub.ok ? sub.submissionId : 0}@q:task_submissions:0`));
    // владельцу и участнику уходят уведомления, но экран очереди обновлён правкой
    expect(edited.length).toBe(1);
    expect(edited[0]!.text).toContain("Откликов на рассмотрении нет.");
    // админу новое сообщение-дубликат не пришло
    expect(sent.slice(before).some((m) => String(m.chatId) === String(admin.tg_id))).toBe(false);
  });

  it("отклонение отклика без причины («-») сообщает участнику об отказе комментировать", async () => {
    const { sql, bot, admin, owner, user, sent } = await setup();
    const task = await createTask(sql, { small: [20, 50], medium: [50, 150], large: [150, 500] }, { title: "Афиша", description: null, price: 40, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    const sub = await submitTask(sql, { taskId: task.id, accountId: user.id, proofFileId: null, comment: "готово" }, T0 + 1);
    const submissionId = sub.ok ? sub.submissionId : 0;
    await bot.handleUpdate(callback(11, admin.tg_id!, `task:reject:${submissionId}@q:task_submissions:0`));
    await bot.handleUpdate(message(12, admin.tg_id!, "-"));
    const rows = await sql.all<{ status: string; reject_reason: string | null }>("SELECT status, reject_reason FROM task_submissions WHERE id = ?", submissionId);
    expect(rows[0]!.status).toBe("rejected");
    expect(rows[0]!.reject_reason).toBe("Администратор отказался комментировать отказ.");
    const notice = sent.filter((m) => String(m.chatId) === String(user.tg_id)).at(-1)!;
    expect(notice.text).toContain("Администратор отказался комментировать отказ.");
  });
});

describe("заявки рынка: причина отклонения", () => {
  it("заказчик отклоняет заявку с «-»: участник узнаёт об отказе комментировать", async () => {
    const { sql, bot, user, user2, sent, edited } = await setup();
    const lot = await createMarketLot(sql, { authorId: user.id, title: "Макет", description: "Нарисовать", price: 50, proofRequired: false, ts: T0 });
    await moderateMarketLot(sql, { lotId: lot.id, moderatorId: user.id, approve: true, reason: null, ts: T0 + 1 });
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: user2.id, ts: T0 + 2 });
    expect(app.ok).toBe(true);
    const appId = app.ok ? app.applicationId : 0;
    await bot.handleUpdate(callback(20, user.tg_id!, `market_reject:${appId}@mo:0:0:0:0`));
    await bot.handleUpdate(message(21, user.tg_id!, "-"));
    const rows = await sql.all<{ status: string; reject_reason: string | null }>("SELECT status, reject_reason FROM market_applications WHERE id = ?", appId);
    expect(rows[0]!.status).toBe("rejected");
    expect(rows[0]!.reject_reason).toBe("Заказчик отказался комментировать отказ.");
    const notice = sent.filter((m) => String(m.chatId) === String(user2.tg_id)).at(-1)!;
    expect(notice.text).toContain("Заказчик отказался комментировать отказ.");
    // экран /myorders заказчика обновлён правкой
    expect(edited.length).toBe(1);
  });
});

describe("мастер задания: повторный клик после завершения", () => {
  it("вторая кнопка мест после создания задания отвечает по-человечески и не создаёт задание", async () => {
    const { bot, sql, admin, answers } = await setup();
    await bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: T0, chat: { id: admin.tg_id!, type: "private" }, from: { id: admin.tg_id!, is_bot: false, first_name: "Test" }, text: "/task new", entities: [{ type: "bot_command", offset: 0, length: 5 }] } } as never);
    await bot.handleUpdate(message(2, admin.tg_id!, "Помочь с афишей"));
    await bot.handleUpdate(message(3, admin.tg_id!, "Нарисовать макет"));
    await bot.handleUpdate(message(4, admin.tg_id!, "40"));
    await bot.handleUpdate(callback(5, admin.tg_id!, "tw_proof:required"));
    await bot.handleUpdate(callback(6, admin.tg_id!, "tw_slots:3"));
    const tasks = await sql.all("SELECT id FROM tasks");
    expect(tasks).toHaveLength(1);
    // повторный клик по старой кнопке: дружелюбный отказ, задание не дублируется
    await bot.handleUpdate(callback(7, admin.tg_id!, "tw_slots:3"));
    expect(answers.at(-1)).toContain("уже завершён");
    expect(answers.at(-1)).not.toContain("Мастер потерян");
    expect(await sql.all("SELECT id FROM tasks")).toHaveLength(1);
  });
});
