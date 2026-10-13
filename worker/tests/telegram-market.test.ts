import { describe, it, expect } from "vitest";
import { Bot } from "grammy";
import { createMarketLot, moderateMarketLot } from "../src/domain/market";
import { makeSql, makeFakeKv, seededRand, T0 } from "./harness";
import { ensureSystemAccounts, register, setRole } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";
import { memFlagStore } from "../src/flags";
import { registerHandlers } from "../src/bot/handlers";

const info = { id: 1, is_bot: true, first_name: "test", username: "test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

describe("Telegram-команды рынка и заданий", () => {
  it("голый /task объясняет создание; мастер /task new выбирает категорию по цене, подтверждение и места — кнопками", async () => {
    const sql = makeSql();
    await ensureSystemAccounts(sql, T0);
    const rand = seededRand(1);
    const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "Owner", tgUsername: "owner" }, T0);
    await setRole(sql, owner.id, owner.id, "owner", 0, T0);
    const bot = new Bot("123456:TESTTOKEN", { botInfo: info as never });
    const replies: string[] = [];
    bot.api.config.use(((_prev: unknown, method: string, payload: Record<string, any>) => {
      if (method === "sendMessage") replies.push(String(payload.text));
      return Promise.resolve({ ok: true, result: true });
    }) as never);
    registerHandlers(bot, { sql, flags: memFlagStore(), kv: makeFakeKv(() => T0), settings: { ...DEFAULT_SETTINGS }, rand, testMode: false });

    const msg = (id: number, text: string) => ({ update_id: id, message: { message_id: id, date: T0, chat: { id: 9, type: "private" }, from: { id: 9, is_bot: false, first_name: "Owner" }, text, entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] : undefined } } as never);
    const cb = (id: number, data: string) => ({ update_id: id, callback_query: { id: `cb${id}`, from: { id: 9, is_bot: false, first_name: "Owner" }, chat_instance: "x", data, message: { message_id: id, date: T0, chat: { id: 9, type: "private" }, from: { id: 1, is_bot: true, first_name: "test" }, text: "x" } } } as never);

    await bot.handleUpdate(msg(1, "/task"));
    expect(replies.join(" | ")).toContain("/task new");
    await bot.handleUpdate(msg(2, "/task new"));
    await bot.handleUpdate(msg(3, "Name"));
    await bot.handleUpdate(msg(4, "Description"));
    await bot.handleUpdate(msg(5, "50"));
    await bot.handleUpdate(cb(6, "tw_proof:required"));
    await bot.handleUpdate(cb(7, "tw_slots:1"));
    expect(await sql.all("SELECT title, price, category, proof, slots FROM tasks")).toMatchObject([{ title: "Name", price: 50, category: "small", proof: "required", slots: 1 }]);
  });

  it("цена вне диапазонов отклоняется и мастер остаётся на шаге цены", async () => {
    const sql = makeSql();
    await ensureSystemAccounts(sql, T0);
    const rand = seededRand(4);
    const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "Owner", tgUsername: "owner" }, T0);
    await setRole(sql, owner.id, owner.id, "owner", 0, T0);
    const bot = new Bot("123456:TESTTOKEN", { botInfo: info as never });
    bot.api.config.use(((_prev: unknown, _method: string) => Promise.resolve({ ok: true, result: true })) as never);
    registerHandlers(bot, { sql, flags: memFlagStore(), kv: makeFakeKv(() => T0), settings: { ...DEFAULT_SETTINGS }, rand, testMode: false });
    const msg = (id: number, text: string) => ({ update_id: id, message: { message_id: id, date: T0, chat: { id: 9, type: "private" }, from: { id: 9, is_bot: false, first_name: "Owner" }, text, entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] : undefined } } as never);
    await bot.handleUpdate(msg(1, "/task new"));
    await bot.handleUpdate(msg(2, "Name"));
    await bot.handleUpdate(msg(3, "Description"));
    await bot.handleUpdate(msg(4, "9999"));
    expect(await sql.all("SELECT id FROM tasks")).toHaveLength(0);
    await bot.handleUpdate(msg(5, "30"));
    const cb = (id: number, data: string) => ({ update_id: id, callback_query: { id: `cb${id}`, from: { id: 9, is_bot: false, first_name: "Owner" }, chat_instance: "x", data, message: { message_id: id, date: T0, chat: { id: 9, type: "private" }, from: { id: 1, is_bot: true, first_name: "test" }, text: "x" } } } as never);
    await bot.handleUpdate(cb(6, "tw_proof:optional"));
    await bot.handleUpdate(cb(7, "tw_slots:-"));
    expect(await sql.all("SELECT title, price, category, slots FROM tasks")).toMatchObject([{ title: "Name", price: 30, category: "small", slots: null }]);
  });

  it("объявление не видно до одобрения модерацией", async () => {
    const sql = makeSql();
    await ensureSystemAccounts(sql, T0);
    const rand = seededRand(2);
    const author = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 19, nick: "Author", tgUsername: "author" }, T0);
    const lot = await createMarketLot(sql, { authorId: author.id, title: "Test", description: "Work", price: 50, proofRequired: true, ts: T0 });
    expect(lot.moderation_status).toBe("pending");
    await moderateMarketLot(sql, { lotId: lot.id, moderatorId: author.id, approve: true, reason: null, ts: T0 + 1 });
    expect(await sql.all("SELECT id FROM market_lots WHERE status='open' AND moderation_status='approved'")).toHaveLength(1);
  });
});
