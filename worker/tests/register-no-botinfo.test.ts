import { describe, expect, it } from "vitest";
import { Bot } from "grammy";
import { makeSql, seededRand, T0, makeFakeKv } from "./harness";
import { ensureSystemAccounts, register, setRole } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";
import { memFlagStore } from "../src/flags";
import { registerHandlers } from "../src/bot/handlers";

// Регрессионный тест на «боты не отвечают»: в webhook-режиме grammy вызывает
// bot.init() лениво (при первом апдейте), поэтому bot.botInfo НЕДОСТУПЕН в момент
// registerHandlers. Раньше обращение к bot.botInfo при регистрации бросало
// «Bot information unavailable», и каждый апдейт падал с 500 до обработки.
// Здесь создаём Bot БЕЗ botInfo (как в проде), мокаем getMe, вызываем init()
// (как это делает webhookCallback), и убеждаемся, что registerHandlers не бросает.
describe("registerHandlers без botInfo (webhook-режим)", () => {
  const BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

  async function setupNoBotInfo() {
    const sql = makeSql();
    await ensureSystemAccounts(sql, T0);
    const rand = seededRand(111);
    const user = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 5, nick: "U", tgUsername: "u" }, T0);
    // ВАЖНО: без botInfo — ровно как new Bot(token) в index.ts.
    const bot = new Bot("123:test");
    const sent: Array<{ chatId: unknown; text: string; caption?: string; photo?: unknown }> = [];
    bot.api.config.use(((_prev: unknown, method: string, payload: Record<string, any>) => {
      if (method === "getMe") return Promise.resolve({ ok: true, result: BOT_INFO });
      if (method === "sendMessage") sent.push({ chatId: payload.chat_id, text: payload.text ?? "" });
      if (method === "sendPhoto") sent.push({ chatId: payload.chat_id, text: "", caption: payload.caption ?? "", photo: payload.photo });
      return Promise.resolve({ ok: true, result: true });
    }) as never);
    return { sql, rand, user, bot, sent };
  }

  it("registerHandlers не бросает при регистрации (до init), команды обрабатываются после init", async () => {
    const { sql, rand, user, bot, sent } = await setupNoBotInfo();
    // registerHandlers вызывается ДО init() в index.ts — не должно бросать.
    expect(() => registerHandlers(bot, { sql, flags: memFlagStore(), kv: makeFakeKv(() => T0), settings: { ...DEFAULT_SETTINGS }, rand, testMode: false })).not.toThrow();
    // webhookCallback вызывает init() перед handleUpdate — эмулируем.
    await bot.init();
    await bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: T0, chat: { id: user.tg_id!, type: "private" }, from: { id: user.tg_id!, is_bot: false, first_name: "U" }, text: "/start", entities: [{ type: "bot_command", offset: 0, length: 6 }] } } as never);
    expect(sent.some((m) => m.text.includes("ViTuCoin"))).toBe(true);
  });

  it("/code после init использует botInfo.username для deep-link", async () => {
    const { sql, rand, bot, sent } = await setupNoBotInfo();
    const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "O", tgUsername: "o" }, T0);
    await setRole(sql, owner.id, owner.id, "owner", 0, T0);
    registerHandlers(bot, { sql, flags: memFlagStore(), kv: makeFakeKv(() => T0), settings: { ...DEFAULT_SETTINGS }, rand, testMode: false });
    await bot.init();
    await bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: T0, chat: { id: owner.tg_id!, type: "private" }, from: { id: owner.tg_id!, is_bot: false, first_name: "O" }, text: "/code new qr 100 1 1", entities: [{ type: "bot_command", offset: 0, length: 5 }] } } as never);
    const msg = sent[sent.length - 1]!;
    // QR уходит как фото; caption содержит ссылку на test_bot (из botInfo), не на хардкод.
    expect(msg.photo).toBeDefined();
    expect(msg.caption).toContain("t.me/test_bot?start=");
    expect(msg.caption).not.toContain("ViTuCoin_bot");
  });
});
