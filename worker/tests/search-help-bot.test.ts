import { describe, expect, it } from "vitest";
import { Bot } from "grammy";
import { makeSql, seededRand, T0, makeFakeKv } from "./harness";
import { ensureSystemAccounts, register, setRole, findById } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";
import { memFlagStore } from "../src/flags";
import { registerHandlers } from "../src/bot/handlers";
import { searchByLogin } from "../src/domain/search";
import { rateSchool } from "../src/domain/profiles";

const TOKEN = "123456:TESTTOKEN";
const BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(41);
  const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "Owner", tgUsername: "owner" }, T0);
  await setRole(sql, owner.id, owner.id, "owner", 0, T0);
  const admin = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 8, nick: "Admin", tgUsername: "admin" }, T0);
  await setRole(sql, owner.id, admin.id, "admin", 0, T0);
  const user = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1, nick: "User", tgUsername: "user" }, T0);
  const other = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 2, nick: "Other", tgUsername: "other" }, T0);
  const bot = new Bot(TOKEN, { botInfo: BOT_INFO as never });
  const sent: Array<{ chatId: unknown; text: string; parse_mode?: string; reply_markup?: unknown }> = [];
  bot.api.config.use(((_prev: unknown, method: string, payload: Record<string, any>) => {
    if (method === "sendMessage") sent.push({ chatId: payload.chat_id, text: payload.text ?? "", parse_mode: payload.parse_mode, reply_markup: payload.reply_markup });
    return Promise.resolve({ ok: true, result: true });
  }) as never);
  registerHandlers(bot, { sql, flags: memFlagStore(), kv: makeFakeKv(() => T0), settings: { ...DEFAULT_SETTINGS }, rand, testMode: false });
  return { sql, owner, admin, user, other, bot, sent };
}

function cmd(updateId: number, tgId: number, text: string) {
  return { update_id: updateId, message: { message_id: updateId, date: T0, chat: { id: tgId, type: "private" }, from: { id: tgId, is_bot: false, first_name: "Test" }, text, entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } } as never;
}

function callback(updateId: number, tgId: number, data: string) {
  return { update_id: updateId, callback_query: { id: `cb${updateId}`, from: { id: tgId, is_bot: false, first_name: "Test" }, chat_instance: "x", data, message: { message_id: updateId, date: T0, chat: { id: tgId, type: "private" }, from: { id: 1, is_bot: true, first_name: "test" }, text: "x" } } } as never;
}

describe("поиск профилей по логину", () => {
  it("searchByLogin: точное совпадение приоритетнее префиксного", async () => {
    const { sql, user } = await setup();
    const exact = await searchByLogin(sql, user.login!, 5);
    expect(exact).toHaveLength(1);
    expect(exact[0]!.id).toBe(user.id);
    const prefix = await searchByLogin(sql, user.login!.slice(0, 2), 5);
    expect(prefix.length).toBeGreaterThanOrEqual(1);
    expect(prefix.some((a) => a.id === user.id)).toBe(true);
    expect(await searchByLogin(sql, "", 5)).toHaveLength(0);
  });

  it("searchByLogin: запрос из одних спецсимволов LIKE не возвращает все логины", async () => {
    const { sql, user } = await setup();
    // % и _ — метасимволы LIKE; после их вырезания префикс пустой → LIKE '%'
    // вернул бы ВСЕ логины. Должен быть пустой результат.
    expect(await searchByLogin(sql, "%_%", 5)).toHaveLength(0);
    expect(await searchByLogin(sql, "%%%", 5)).toHaveLength(0);
    expect(await searchByLogin(sql, "_", 5)).toHaveLength(0);
    // Реальный префикс по-прежнему работает.
    expect(await searchByLogin(sql, user.login!.slice(0, 2), 5).then((r) => r.some((a) => a.id === user.id))).toBe(true);
  });

  it("/search ЛОГИН показывает профиль с кнопками школьной оценки", async () => {
    const { bot, other, sent } = await setup();
    await bot.handleUpdate(cmd(1, 1, "/start"));
    await bot.handleUpdate(cmd(2, 1, `/search ${other.login}`));
    const card = sent[sent.length - 1]!;
    expect(card.text).toContain(other.login!);
    expect(card.text).toContain("Школьная репутация");
    expect(card.parse_mode).toBe("HTML");
    const markup = JSON.stringify(card.reply_markup);
    for (let s = 1; s <= 5; s++) expect(markup).toContain(`school_rate:${other.id}:${s}`);
  });

  it("не найденный логин даёт понятный ответ, а не пустоту", async () => {
    const { bot, sent } = await setup();
    await bot.handleUpdate(cmd(1, 1, "/start"));
    await bot.handleUpdate(cmd(2, 1, "/search ZZZZZZ"));
    const reply = sent[sent.length - 1]!;
    expect(reply.text).toContain("не найден");
    expect(reply.text).toContain("ZZZZZZ");
  });

  it("оценка из поиска сохраняется в school_ratings и видна в профиле", async () => {
    const { sql, bot, user, other, sent } = await setup();
    await bot.handleUpdate(cmd(1, 1, "/start"));
    await bot.handleUpdate(cmd(2, 1, `/search ${other.login}`));
    await bot.handleUpdate(callback(3, 1, `school_rate:${other.id}:4`));
    const rows = await sql.all<{ score: number }>("SELECT score FROM school_ratings WHERE rater_id = ? AND target_id = ?", user.id, other.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.score).toBe(4);
    expect(sent[sent.length - 1]!.text).toContain("оценку 4");
    // Повторная оценка в ту же неделю отклоняется.
    const again = await rateSchool(sql, { raterId: user.id, targetId: other.id, score: 5, comment: null, ts: T0 + 3600 });
    expect(again.ok).toBe(false);
  });

  it("себя оценить нельзя: в собственном профиле кнопок оценки нет", async () => {
    const { bot, user, sent } = await setup();
    await bot.handleUpdate(cmd(1, user.tg_id!, "/start"));
    await bot.handleUpdate(cmd(2, user.tg_id!, "/profile"));
    const card = sent[sent.length - 1]!;
    expect(JSON.stringify(card.reply_markup ?? "")).not.toContain("school_rate");
    expect(card.text).not.toContain("Поставьте школьную оценку");
  });
});

describe("справка по ролям", () => {
  it("обычному участнику /help не показывает админские команды", async () => {
    const { bot, sent } = await setup();
    await bot.handleUpdate(cmd(1, 1, "/start"));
    await bot.handleUpdate(cmd(2, 1, "/help"));
    const help = sent[sent.length - 1]!;
    expect(help.text).toContain("/send");
    expect(help.text).toContain("/search");
    expect(help.text).toContain("/myorders");
    expect(help.text).not.toContain("/grant");
    expect(help.text).not.toContain("/repair");
    expect(help.text).not.toContain("Администрирование");
    expect(help.text).not.toContain("/balance");
  });

  it("админу /help показывает админский блок, но не команды владельца", async () => {
    const { bot, admin, sent } = await setup();
    await bot.handleUpdate(cmd(1, admin.tg_id!, "/start"));
    await bot.handleUpdate(cmd(2, admin.tg_id!, "/help"));
    const help = sent[sent.length - 1]!;
    expect(help.text).toContain("Администрирование");
    expect(help.text).toContain("/queue");
    expect(help.text).not.toContain("/grant");
    expect(help.text).not.toContain("/repair");
  });

  it("владельцу /help показывает все команды", async () => {
    const { bot, owner, sent } = await setup();
    await bot.handleUpdate(cmd(1, owner.tg_id!, "/start"));
    await bot.handleUpdate(cmd(2, owner.tg_id!, "/help"));
    const help = sent[sent.length - 1]!;
    expect(help.text).toContain("/grant");
    expect(help.text).toContain("/correct");
    expect(help.text).toContain("/repair");
    expect(help.text).toContain("/stats");
  });
});

describe("/balance удалён, /me показывает баланс", () => {
  it("/balance больше не обрабатывается, /me показывает логин и баланс", async () => {
    const { bot, user, sent } = await setup();
    await bot.handleUpdate(cmd(1, user.tg_id!, "/start"));
    const before = sent.length;
    await bot.handleUpdate(cmd(2, user.tg_id!, "/balance"));
    expect(sent.length).toBe(before); // бот молчит: команды нет
    await bot.handleUpdate(cmd(3, user.tg_id!, "/me"));
    const me = sent[sent.length - 1]!;
    expect(me.text).toContain(`Логин: ${user.login}`);
    expect(me.text).toContain("Баланс: 0 витов");
    expect(me.text).toContain("Роль: участник");
  });
});
