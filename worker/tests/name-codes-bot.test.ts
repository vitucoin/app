import { describe, expect, it } from "vitest";
import { Bot } from "grammy";
import { makeSql, seededRand, T0, makeFakeKv } from "./harness";
import { ensureSystemAccounts, register, setRole, findByTgId } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";
import { memFlagStore } from "../src/flags";
import { registerHandlers } from "../src/bot/handlers";

const TOKEN = "123456:TESTTOKEN";
const BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(91);
  const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "Owner", tgUsername: "owner" }, T0);
  await setRole(sql, owner.id, owner.id, "owner", 0, T0);
  const user = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1, nick: "User", tgUsername: "user" }, T0);
  const bot = new Bot(TOKEN, { botInfo: BOT_INFO as never });
  const sent: Array<{ chatId: unknown; text: string; caption?: string; photo?: unknown; reply_markup?: unknown }> = [];
  bot.api.config.use(((_prev: unknown, method: string, payload: Record<string, any>) => {
    if (method === "sendMessage") sent.push({ chatId: payload.chat_id, text: payload.text ?? "", reply_markup: payload.reply_markup });
    if (method === "sendPhoto") sent.push({ chatId: payload.chat_id, text: "", caption: payload.caption ?? "", photo: payload.photo, reply_markup: payload.reply_markup });
    return Promise.resolve({ ok: true, result: true });
  }) as never);
  registerHandlers(bot, { sql, flags: memFlagStore(), kv: makeFakeKv(() => T0), settings: { ...DEFAULT_SETTINGS }, rand, testMode: false });
  return { sql, owner, user, bot, sent };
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

describe("смена имени при неизменном логине", () => {
  it("/me предлагает изменить имя и скопировать логин", async () => {
    const { bot, user, sent } = await setup();
    await bot.handleUpdate(cmd(1, user.tg_id!, "/start"));
    await bot.handleUpdate(cmd(2, user.tg_id!, "/me"));
    const me = sent[sent.length - 1]!;
    const markup = JSON.stringify(me.reply_markup);
    expect(markup).toContain("copy_text");
    expect(markup).toContain(user.login!);
    expect(markup).toContain("me_name");
  });

  it("имя меняется, логин остаётся прежним", async () => {
    const { sql, bot, user, sent } = await setup();
    await bot.handleUpdate(cmd(1, user.tg_id!, "/start"));
    await bot.handleUpdate(callback(2, user.tg_id!, "me_name"));
    await bot.handleUpdate(text(3, user.tg_id!, "Новое имя"));
    const acc = await findByTgId(sql, user.tg_id!);
    expect(acc!.nick).toBe("Новое имя");
    expect(acc!.login).toBe(user.login);
    expect(sent[sent.length - 1]!.text).toContain("Имя изменено");
    expect(sent[sent.length - 1]!.text).toContain(user.login!);
  });

  it("пустое имя отклоняется", async () => {
    const { sql, bot, user, sent } = await setup();
    await bot.handleUpdate(cmd(1, user.tg_id!, "/start"));
    await bot.handleUpdate(callback(2, user.tg_id!, "me_name"));
    await bot.handleUpdate(text(3, user.tg_id!, "   "));
    const acc = await findByTgId(sql, user.tg_id!);
    expect(acc!.nick).toBe("User");
    expect(sent[sent.length - 1]!.text).toContain("не может быть пустым");
  });

  it("слишком длинное имя отклоняется", async () => {
    const { sql, bot, user, sent } = await setup();
    await bot.handleUpdate(cmd(1, user.tg_id!, "/start"));
    await bot.handleUpdate(callback(2, user.tg_id!, "me_name"));
    await bot.handleUpdate(text(3, user.tg_id!, "ы".repeat(65)));
    const acc = await findByTgId(sql, user.tg_id!);
    expect(acc!.nick).toBe("User");
    expect(sent[sent.length - 1]!.text).toContain("слишком длинное");
  });
});

describe("создание кодов", () => {
  it("promo-код создаётся текстом с кнопкой copyText", async () => {
    const { bot, owner, sent } = await setup();
    await bot.handleUpdate(cmd(1, owner.tg_id!, "/code new promo 100 5 24 квиз"));
    const msg = sent[sent.length - 1]!;
    expect(msg.text).toContain("Промокод создан");
    expect(msg.text).toContain("/promo");
    const markup = JSON.stringify(msg.reply_markup);
    expect(markup).toContain("copy_text");
    expect(markup).toContain("Скопировать код");
  });

  it("qr-код создаётся картинкой (sendPhoto) со ссылкой на тестового бота", async () => {
    const { bot, owner, sent } = await setup();
    await bot.handleUpdate(cmd(1, owner.tg_id!, "/code new qr 200 2 1 тест"));
    const msg = sent[sent.length - 1]!;
    // QR уходит как фото, а не как текст.
    expect(msg.photo).toBeDefined();
    expect(msg.caption).toContain("QR-код создан");
    // Ссылка ведёт на test_bot (имя из botInfo), а не на хардкод ViTuCoin_bot.
    expect(msg.caption).toContain("t.me/test_bot?start=");
    expect(msg.caption).not.toContain("ViTuCoin_bot");
    expect(JSON.stringify(msg.reply_markup)).toContain("copy_text");
  });

  it("созданный promo-код активируется командой /promo", async () => {
    const { sql, bot, owner, user, sent } = await setup();
    await bot.handleUpdate(cmd(1, owner.tg_id!, "/code new promo 50 3 24"));
    const created = sent[sent.length - 1]!;
    const code = (created.text.match(/Промокод создан: ([A-Z0-9]{8})/) ?? [])[1];
    expect(code).toBeTruthy();
    await bot.handleUpdate(cmd(2, user.tg_id!, "/start"));
    await bot.handleUpdate(cmd(3, user.tg_id!, `/promo ${code}`));
    const result = sent[sent.length - 1]!;
    expect(result.text).toContain("Код активирован");
    const acc = await findByTgId(sql, user.tg_id!);
    const bal = await sql.all<{ balance: number }>("SELECT balance FROM balances WHERE account_id = ?", acc!.id);
    // В тесте nowSec() далеко от фиксированного T0, поэтому участник считается
    // «зарегистрированным» и получает долю qrOldPercent (65%): floor(50*0.65)=32.
    // Ветка isNewUser покрыта отдельно в tests/codes.test.ts.
    expect(bal[0]!.balance).toBe(32);
  });
});
