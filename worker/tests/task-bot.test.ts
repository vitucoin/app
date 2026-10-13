import { describe, expect, it } from "vitest";
import { Bot } from "grammy";
import { makeSql, seededRand, T0, makeFakeKv } from "./harness";
import { ensureSystemAccounts, register, setRole, balanceOf } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";
import { memFlagStore } from "../src/flags";
import { registerHandlers } from "../src/bot/handlers";
import { createTask, submitTask } from "../src/domain/tasks";

const TOKEN = "123456:TESTTOKEN";
const BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(17);
  const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "Owner", tgUsername: "owner" }, T0);
  await setRole(sql, owner.id, owner.id, "owner", 0, T0);
  const admin = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 8, nick: "Admin", tgUsername: "admin" }, T0);
  await setRole(sql, owner.id, admin.id, "admin", 0, T0);
  const user = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1, nick: "User", tgUsername: "user" }, T0);
  const flags = memFlagStore();
  const bot = new Bot(TOKEN, { botInfo: BOT_INFO as never });
  const sent: Array<{ chatId: unknown; text: string; reply_markup?: unknown }> = [];
  bot.api.config.use(((prev: (method: string, payload: Record<string, any>, signal?: AbortSignal) => Promise<unknown>, method: string, payload: Record<string, any>) => {
    if (method === "sendMessage") sent.push({ chatId: payload.chat_id, text: payload.text ?? "", reply_markup: payload.reply_markup });
    return Promise.resolve({ ok: true, result: true });
  }) as never);
  registerHandlers(bot, { sql, flags, kv: makeFakeKv(() => T0), settings: { ...DEFAULT_SETTINGS }, rand, testMode: false });
  return { sql, rand, owner, admin, user, flags, bot, sent };
}

function message(updateId: number, tgId: number, text: string, type: "private" = "private") {
  return { update_id: updateId, message: { message_id: updateId, date: T0, chat: { id: tgId, type }, from: { id: tgId, is_bot: false, first_name: "Test" }, text } } as never;
}

function callback(updateId: number, tgId: number, data: string) {
  return { update_id: updateId, callback_query: { id: `cb${updateId}`, from: { id: tgId, is_bot: false, first_name: "Test" }, chat_instance: "x", data, message: { message_id: updateId, date: T0, chat: { id: tgId, type: "private" }, from: { id: 1, is_bot: true, first_name: "test" }, text: "x" } } } as never;
}

describe("Telegram workflow заданий", () => {
  it("админ создаёт задание пошаговым диалогом: категория определяется по цене, подтверждение и места — кнопками", async () => {
    const { bot, sql, admin } = await setup();
    await bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: T0, chat: { id: admin.tg_id!, type: "private" }, from: { id: admin.tg_id!, is_bot: false, first_name: "Test" }, text: "/task new", entities: [{ type: "bot_command", offset: 0, length: 5 }] } } as never);
    await bot.handleUpdate(message(2, admin.tg_id!, "Помочь с афишей"));
    await bot.handleUpdate(message(3, admin.tg_id!, "Нарисовать макет"));
    await bot.handleUpdate(message(4, admin.tg_id!, "40"));
    await bot.handleUpdate(callback(5, admin.tg_id!, "tw_proof:required"));
    await bot.handleUpdate(callback(6, admin.tg_id!, "tw_slots:3"));
    const tasks = await sql.all<{ title: string; description: string; price: number; slots: number; proof: string; category: string }>("SELECT * FROM tasks");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ title: "Помочь с афишей", description: "Нарисовать макет", price: 40, slots: 3, proof: "required", category: "small" });
  });

  it("участник откликается, присылает фото file_id, админ одобряет и участник получает уведомление без немедленного начисления", async () => {
    const { bot, sql, owner, admin, user, sent } = await setup();
    const task = await createTask(sql, { small: [20, 50], medium: [50, 150], large: [150, 500] }, { title: "Афиша", description: null, price: 40, category: "small", proof: "required", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    await bot.handleUpdate({ update_id: 20, callback_query: { id: "cb1", from: { id: user.tg_id, is_bot: false, first_name: "Test" }, chat_instance: "x", data: `task:apply:${task.id}`, message: { message_id: 20, date: T0, chat: { id: user.tg_id, type: "private" }, from: { id: 1, is_bot: true, first_name: "test" }, text: "task" } } } as never);
    await bot.handleUpdate({ update_id: 21, message: { message_id: 21, date: T0, chat: { id: user.tg_id, type: "private" }, from: { id: user.tg_id, is_bot: false, first_name: "Test" }, photo: [{ file_id: "photo-small", file_unique_id: "a", width: 10, height: 10 }, { file_id: "photo-large", file_unique_id: "b", width: 20, height: 20 }] } } as never);
    const submitted = await sql.all<{ id: number; proof_file_id: string }>("SELECT id, proof_file_id FROM task_submissions WHERE account_id = ?", user.id);
    expect(submitted[0]!.proof_file_id).toBe("photo-large");
    expect(sent.some((m) => String(m.chatId) === String(admin.tg_id) && m.text.includes("Новый отклик"))).toBe(true);

    await bot.handleUpdate({ update_id: 22, callback_query: { id: "cb2", from: { id: admin.tg_id, is_bot: false, first_name: "Test" }, chat_instance: "x", data: `task:approve:${submitted[0]!.id}`, message: { message_id: 22, date: T0, chat: { id: admin.tg_id, type: "private" }, from: { id: 1, is_bot: true, first_name: "test" }, text: "queue" } } } as never);
    expect(await balanceOf(sql, user.id)).toBe(0);
    expect(sent.some((m) => String(m.chatId) === String(user.tg_id) && m.text.includes("одобрен"))).toBe(true);
    expect(await sql.all("SELECT id FROM task_reward_queue WHERE submission_id = ? AND status = 'pending'", submitted[0]!.id)).toHaveLength(1);
  });

  it("владелец получает уведомление о новой жалобе в формате «#тэг (номер)» с кнопкой открытия", async () => {
    const { bot, owner, sent } = await setup();
    await bot.handleUpdate({ update_id: 40, message: { message_id: 40, date: T0, chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false, first_name: "Test" }, text: "/report", entities: [{ type: "bot_command", offset: 0, length: 7 }] } } as never);
    await bot.handleUpdate({ update_id: 41, callback_query: { id: "cb4", from: { id: 1, is_bot: false, first_name: "Test" }, chat_instance: "x", data: "rep_tag:0", message: { message_id: 41, date: T0, chat: { id: 1, type: "private" }, from: { id: 1, is_bot: true, first_name: "test" }, text: "tag" } } } as never);
    await bot.handleUpdate({ update_id: 42, message: { message_id: 42, date: T0, chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false, first_name: "Test" }, text: "Не пришли админские кнопки" } } as never);
    const notification = sent.find((m) => String(m.chatId) === String(owner.tg_id) && m.text.includes("Новая жалоба"));
    expect(notification).toBeDefined();
    expect(notification!.text).toMatch(/Новая жалоба — #перевод \(R-\d{6}\)/);
    expect(notification!.text).toContain("Не пришли админские кнопки");
    expect(JSON.stringify(notification?.reply_markup)).toContain("report:");
    expect(JSON.stringify(notification?.reply_markup)).toContain("Открыть жалобу");
  });

  it("owner завершает начисление из очереди и уведомляет пользователя", async () => {
    const { bot, sql, owner, user, sent } = await setup();
    const task = await createTask(sql, { small: [20, 50], medium: [50, 150], large: [150, 500] }, { title: "Афиша", description: null, price: 40, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    const sub = await submitTask(sql, { taskId: task.id, accountId: user.id, proofFileId: null, comment: "готово" }, T0 + 1);
    expect(sub.ok).toBe(true);
    await sql.run("UPDATE task_submissions SET status = 'approved', reviewed_by = ?, reviewed_at = ? WHERE id = ?", owner.id, T0 + 2, sub.ok ? sub.submissionId : 0);
    await sql.run("INSERT INTO task_reward_queue (submission_id, status, created_at) VALUES (?, 'pending', ?)", sub.ok ? sub.submissionId : 0, T0 + 2);
    await bot.handleUpdate({ update_id: 30, callback_query: { id: "cb3", from: { id: owner.tg_id, is_bot: false, first_name: "Test" }, chat_instance: "x", data: `task:grant:${sub.ok ? sub.submissionId : 0}`, message: { message_id: 30, date: T0, chat: { id: owner.tg_id, type: "private" }, from: { id: 1, is_bot: true, first_name: "test" }, text: "queue" } } } as never);
    expect(await balanceOf(sql, user.id)).toBe(40);
    expect(sent.some((m) => String(m.chatId) === String(user.tg_id) && m.text.includes("начислено 40 витов"))).toBe(true);
  });
});