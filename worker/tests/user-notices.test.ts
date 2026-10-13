import { describe, expect, it } from "vitest";
import { Bot } from "grammy";
import { makeSql, seededRand, T0, makeFakeKv } from "./harness";
import { ensureSystemAccounts, register, setRole } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";
import { memFlagStore } from "../src/flags";
import { registerHandlers } from "../src/bot/handlers";
import { telegramCreditNotifier } from "../src/notifications";
import { transfer } from "../src/domain/money";
import { answerReport, reportByNumber } from "../src/domain/reports";

const TOKEN = "123456:TESTTOKEN";
const BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

async function botSetup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(23);
  const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "Owner", tgUsername: "owner" }, T0);
  await setRole(sql, owner.id, owner.id, "owner", 0, T0);
  const flags = memFlagStore();
  const bot = new Bot(TOKEN, { botInfo: BOT_INFO as never });
  const sent: Array<{ chatId: unknown; text: string; parse_mode?: string; reply_markup?: unknown }> = [];
  bot.api.config.use(((prev: unknown, method: string, payload: Record<string, any>) => {
    if (method === "sendMessage") sent.push({ chatId: payload.chat_id, text: payload.text ?? "", parse_mode: payload.parse_mode, reply_markup: payload.reply_markup });
    return Promise.resolve({ ok: true, result: true });
  }) as never);
  registerHandlers(bot, { sql, flags, kv: makeFakeKv(() => T0), settings: { ...DEFAULT_SETTINGS }, rand, testMode: false, botToken: TOKEN });
  return { sql, owner, flags, bot, sent };
}

function cmd(updateId: number, tgId: number, text: string) {
  return { update_id: updateId, message: { message_id: updateId, date: T0, chat: { id: tgId, type: "private" }, from: { id: tgId, is_bot: false, first_name: "Test" }, text, entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } } as never;
}

function text(updateId: number, tgId: number, body: string) {
  return { update_id: updateId, message: { message_id: updateId, date: T0, chat: { id: tgId, type: "private" }, from: { id: tgId, is_bot: false, first_name: "Test" }, text: body } } as never;
}

function tagClick(updateId: number, tgId: number, data: string) {
  return { update_id: updateId, callback_query: { id: `cb${updateId}`, from: { id: tgId, is_bot: false, first_name: "Test" }, chat_instance: "x", data, message: { message_id: updateId, date: T0, chat: { id: tgId, type: "private" }, from: { id: 1, is_bot: true, first_name: "test" }, text: "tag" } } } as never;
}

describe("сообщение о поступлении витов", () => {
  it("называет отправителя и показывает баланс с учётом поступления", async () => {
    const sql = makeSql();
    await ensureSystemAccounts(sql, T0);
    const rand = seededRand(31);
    const sender = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 100, nick: "Отправитель", tgUsername: "s" }, T0);
    const receiver = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 200, nick: "Получатель", tgUsername: "r" }, T0);
    await sql.run("UPDATE balances SET balance = 100 WHERE account_id = ?", sender.id);

    const bodies: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: { body?: unknown }) => {
      bodies.push(String(init.body));
      return { ok: true, status: 200 } as Response;
    }) as never;
    try {
      await transfer(sql, { fromId: sender.id, toId: receiver.id, amount: 30 }, "op-notice", T0, telegramCreditNotifier(sql, TOKEN));
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(bodies).toHaveLength(1);
    const payload = JSON.parse(bodies[0]!) as { chat_id: number; text: string };
    expect(payload.chat_id).toBe(receiver.tg_id);
    expect(payload.text).toContain(sender.login!);
    expect(payload.text).toContain("Отправитель");
    expect(payload.text).toContain("30 витов");
    expect(payload.text).toContain("Баланс: 30 витов");
  });
});

describe("приветствие при запуске бота", () => {
  it("объясняет назначение бота, показывает логин, баланс и команды", async () => {
    const { bot, sent } = await botSetup();
    await bot.handleUpdate(cmd(1, 55, "/start"));
    expect(sent).toHaveLength(1);
    const welcome = sent[0]!;
    expect(String(welcome.chatId)).toBe("55");
    expect(welcome.text).toContain("бот-банк");
    expect(welcome.text).toContain("виты");
    expect(welcome.text).toContain("Баланс: 0 витов");
    expect(welcome.text).toContain("/send");
    expect(welcome.text).toContain("/report");
    expect(welcome.text).toMatch(/логин/i);
    expect(welcome.parse_mode).toBe("HTML");
  });
});

describe("жалобы глазами автора", () => {
  it("подтверждает отправку жалобы и обещает рассмотрение в ближайшее время", async () => {
    const { bot, sent } = await botSetup();
    await bot.handleUpdate(cmd(1, 55, "/start"));
    await bot.handleUpdate(cmd(2, 55, "/report"));
    await bot.handleUpdate(tagClick(3, 55, "rep_tag:0"));
    await bot.handleUpdate(text(4, 55, "Перевод не дошёл"));
    const confirmation = sent[sent.length - 1]!;
    expect(confirmation.text).toMatch(/R-\d{6}/);
    expect(confirmation.text).toContain("отправлена");
    expect(confirmation.text).toContain("ближайшее время");
    expect(JSON.stringify(confirmation.reply_markup)).toContain("myrep:");
    expect(JSON.stringify(confirmation.reply_markup)).toContain("Мои жалобы");
  });

  it("показывает историю обращений и ответ администрации по команде /myreports", async () => {
    const { bot, sql, owner, sent } = await botSetup();
    await bot.handleUpdate(cmd(1, 55, "/start"));
    await bot.handleUpdate(cmd(2, 55, "/report"));
    await bot.handleUpdate(tagClick(3, 55, "rep_tag:0"));
    await bot.handleUpdate(text(4, 55, "Перевод не дошёл"));
    const author = (await sql.all<{ id: number }>("SELECT id FROM accounts WHERE tg_id = 55"))[0]!;
    const rep = await reportByNumber(sql, (sent[sent.length - 1]!.text.match(/R-\d{6}/) ?? [""])[0]!);
    await answerReport(sql, { reportId: rep!.id, answer: "Проверили, виты зачислены", byId: owner.id }, T0 + 60);
    expect(author.id).toBe(rep!.account_id);

    await bot.handleUpdate(cmd(5, 55, "/myreports"));
    const history = sent[sent.length - 1]!;
    expect(String(history.chatId)).toBe("55");
    expect(history.text).toContain(rep!.number);
    expect(history.text).toContain("Перевод не дошёл");
    expect(history.text).toContain("Проверили, виты зачислены");
    expect(history.text).toContain("есть ответ");
  });
});
