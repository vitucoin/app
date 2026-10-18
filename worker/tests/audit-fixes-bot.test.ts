import { describe, expect, it } from "vitest";
import { Bot } from "grammy";
import { makeSql, seededRand, T0, makeFakeKv } from "./harness";
import { ensureSystemAccounts, register, setRole } from "../src/domain/accounts";
import { accrue } from "../src/domain/money";
import { DEFAULT_SETTINGS, loadSettings } from "../src/settings";
import { memFlagStore, setFlag } from "../src/flags";
import { registerHandlers } from "../src/bot/handlers";
import { createMarketLot, moderateMarketLot } from "../src/domain/market";
import { createReport } from "../src/domain/reports";

const TOKEN = "123456:TESTTOKEN";
const BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

const caps = { capMonth: DEFAULT_SETTINGS.capMonth, capDay: DEFAULT_SETTINGS.capDay, capSeason: DEFAULT_SETTINGS.capSeason };

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(42);
  const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "Owner", tgUsername: "owner" }, T0);
  await setRole(sql, owner.id, owner.id, "owner", 0, T0);
  const admin = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 8, nick: "Admin", tgUsername: "admin" }, T0);
  await setRole(sql, owner.id, admin.id, "admin", 0, T0);
  const user = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1, nick: "User", tgUsername: "user" }, T0);
  const flags = memFlagStore();
  const bot = new Bot(TOKEN, { botInfo: BOT_INFO as never });
  const sent: Array<{ chatId: unknown; text: string; reply_markup?: unknown }> = [];
  const edited: Array<{ chatId: unknown; text: string; reply_markup?: unknown }> = [];
  const answered: Array<{ text: string }> = [];
  bot.api.config.use(((_prev: unknown, method: string, payload: Record<string, any>) => {
    if (method === "sendMessage") sent.push({ chatId: payload.chat_id, text: payload.text ?? "", reply_markup: payload.reply_markup });
    if (method === "editMessageText") edited.push({ chatId: payload.chat_id, text: payload.text ?? "", reply_markup: payload.reply_markup });
    if (method === "answerCallbackQuery") answered.push({ text: payload.text ?? "" });
    return Promise.resolve({ ok: true, result: true });
  }) as never);
  registerHandlers(bot, { sql, flags, kv: makeFakeKv(() => T0), settings: { ...DEFAULT_SETTINGS }, rand, testMode: false });
  return { sql, owner, admin, user, flags, bot, sent, edited, answered };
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

describe("аудит 18.10: правки бота", () => {
  it("S1-F05: /delme — двухшаговое удаление с подтверждением кнопкой", async () => {
    const { sql, bot, user, sent, answered } = await setup();
    await accrue(sql, caps, { toId: user.id, amount: 50, kind: "accrual", reason: "стартовое", ref: null, actorId: user.id, opId: "seed:delme:1" }, T0);

    // Первый /delme: только предупреждение и кнопки, аккаунт жив.
    await bot.handleUpdate(cmd(1, user.tg_id!, "/delme"));
    const ask = sent[sent.length - 1]!;
    expect(ask.text).toContain("необратимо");
    expect(JSON.stringify(ask.reply_markup)).toContain("delme_yes");
    expect(JSON.stringify(ask.reply_markup)).toContain("delme_no");
    const alive = await sql.all<{ deleted_at: number | null }>("SELECT deleted_at FROM accounts WHERE id = ?", user.id);
    expect(alive[0]!.deleted_at).toBeNull();

    // Текстовый ответ в мастере удаления не двигает — только кнопка.
    await bot.handleUpdate(text(2, user.tg_id!, "да, удаляй"));
    expect(sent[sent.length - 1]!.text).toContain("Нажмите кнопку подтверждения");
    const stillAlive = await sql.all<{ deleted_at: number | null }>("SELECT deleted_at FROM accounts WHERE id = ?", user.id);
    expect(stillAlive[0]!.deleted_at).toBeNull();

    // Подтверждение кнопкой: аккаунт удалён, остаток сожжён одной записью.
    await bot.handleUpdate(callback(3, user.tg_id!, "delme_yes"));
    const deleted = await sql.all<{ deleted_at: number | null }>("SELECT deleted_at FROM accounts WHERE id = ?", user.id);
    expect(deleted[0]!.deleted_at).not.toBeNull();
    const burns = await sql.all<{ id: number }>("SELECT id FROM ledger WHERE op_id LIKE 'del:%'");
    expect(burns).toHaveLength(1);
    expect(sent[sent.length - 1]!.text).toContain("Аккаунт удалён");

    // Повторное нажатие delme_yes: не падает и не жжёт второй раз.
    await bot.handleUpdate(callback(4, user.tg_id!, "delme_yes"));
    const burnsAfter = await sql.all<{ id: number }>("SELECT id FROM ledger WHERE op_id LIKE 'del:%'");
    expect(burnsAfter).toHaveLength(1);
    expect(answered.some((a) => a.text.includes("/delme"))).toBe(true);
  });

  it("S1-F05: /delme — отмена кнопкой сохраняет аккаунт", async () => {
    const { sql, bot, user, sent } = await setup();
    await bot.handleUpdate(cmd(1, user.tg_id!, "/delme"));
    await bot.handleUpdate(callback(2, user.tg_id!, "delme_no"));
    expect(sent[sent.length - 1]!.text).toContain("отменено");
    const alive = await sql.all<{ deleted_at: number | null }>("SELECT deleted_at FROM accounts WHERE id = ?", user.id);
    expect(alive[0]!.deleted_at).toBeNull();
  });

  it("F-029: снятый модератор не может ответить на жалобу в открытом мастере", async () => {
    const { sql, bot, owner, admin, user, sent } = await setup();
    await createReport(sql, { accountId: user.id, tag: "ошибка", text: "Кнопки не пришли", refKind: null, refId: null }, T0);
    // Модератор открывает мастер ответа...
    await bot.handleUpdate(callback(1, admin.tg_id!, "report_answer:1"));
    // ...и теряет роль до отправки текста.
    await setRole(sql, owner.id, admin.id, "user", 0, T0 + 1);
    await bot.handleUpdate(text(2, admin.tg_id!, "Ответ администрации"));

    const reports = await sql.all<{ status: string }>("SELECT status FROM reports WHERE id = 1");
    expect(reports[0]!.status).toBe("new");
    expect(sent[sent.length - 1]!.text).toContain("Недостаточно прав");
  });

  it("F-011: /set владельца меняет настройку, неизвестный ключ и чужая роль отклоняются", async () => {
    const { sql, bot, owner, user, sent } = await setup();
    await bot.handleUpdate(cmd(1, owner.tg_id!, "/set capDay 777"));
    expect(sent[sent.length - 1]!.text).toContain("capDay обновлена");
    const s = await loadSettings(sql);
    expect(s.capDay).toBe(777);

    // Неизвестный ключ: ошибка и настройки не изменились.
    await bot.handleUpdate(cmd(2, owner.tg_id!, "/set loginLength 8"));
    expect(sent[sent.length - 1]!.text).toContain("не меняется через /set");
    const s2 = await loadSettings(sql);
    expect(s2.capDay).toBe(777);
    expect(s2.loginLength).toBe(DEFAULT_SETTINGS.loginLength);

    // Недопустимое значение: ошибка от setSetting.
    await bot.handleUpdate(cmd(3, owner.tg_id!, "/set capDay -5"));
    expect(sent[sent.length - 1]!.text).toContain("Недопустимое значение");
    const s3 = await loadSettings(sql);
    expect(s3.capDay).toBe(777);

    // Обычный участник: отказ.
    await bot.handleUpdate(cmd(4, user.tg_id!, "/set capDay 5"));
    expect(sent[sent.length - 1]!.text).toContain("Недостаточно прав");

    // /set без аргументов: список доступных ключей.
    await bot.handleUpdate(cmd(5, owner.tg_id!, "/set"));
    const list = sent[sent.length - 1]!.text;
    expect(list).toContain("capDay");
    expect(list).toContain("777");
    expect(list).toContain("marketFeePercent");
  });

  it("F-013: /audit показывает последние записи журнала владельцу", async () => {
    const { bot, owner, user, sent } = await setup();
    await bot.handleUpdate(cmd(1, owner.tg_id!, "/set capDay 777"));
    await bot.handleUpdate(cmd(2, owner.tg_id!, "/audit"));
    const auditReply = sent[sent.length - 1]!.text;
    expect(auditReply).toContain("setting_change");
    expect(auditReply).toContain("capDay=777");

    // Не владельцу — отказ.
    await bot.handleUpdate(cmd(3, user.tg_id!, "/audit"));
    expect(sent[sent.length - 1]!.text).toContain("Недостаточно прав");
  });

  it("F-022: при выключенном флаге рынка создание лота и заявка блокируются, чтение работает", async () => {
    const { sql, bot, owner, user, flags, sent, edited, answered } = await setup();
    const lot = await createMarketLot(sql, { authorId: user.id, title: "Сделать сайт", description: "Лендинг", price: 300, proofRequired: false, ts: T0 });
    await moderateMarketLot(sql, { lotId: lot.id, moderatorId: owner.id, approve: true, reason: null, ts: T0 + 1 });

    await setFlag(flags, "market", true, 30);

    // /market — меню (группировка команд): чтение не гейтится.
    await bot.handleUpdate(cmd(1, user.tg_id!, "/market"));
    expect(JSON.stringify(sent[sent.length - 1]!.reply_markup)).toContain("market_page:0");
    // Список объявлений по кнопке меню по-прежнему виден при выключенном рынке.
    await bot.handleUpdate(callback(4, user.tg_id!, "market_page:0"));
    expect(edited.some((m) => m.text.includes("Сделать сайт"))).toBe(true);

    // Создание лота блокируется: псевдоним /market_new отвечает причиной.
    await bot.handleUpdate(cmd(2, user.tg_id!, "/market_new"));
    expect(sent[sent.length - 1]!.text).toContain("Рынок временно отключён");
    // И кнопка выбора типа объявления в меню рынка.
    await bot.handleUpdate(callback(5, user.tg_id!, "mn_kind:want"));
    expect(answered[answered.length - 1]!.text).toContain("Рынок временно отключён");

    // Заявка блокируется.
    await bot.handleUpdate(callback(3, user.tg_id!, `market_apply:${lot.id}`));
    expect(answered[answered.length - 1]!.text).toContain("Рынок временно отключён");
    const apps = await sql.all<{ id: number }>("SELECT id FROM market_applications");
    expect(apps).toHaveLength(0);
  });

  it("S1-F04: /start при закрытой регистрации отвечает причиной, а не молчит", async () => {
    const { bot, flags, sent } = await setup();
    await setFlag(flags, "signup", true, 30);
    await bot.handleUpdate(cmd(1, 77, "/start"));
    expect(sent[sent.length - 1]!.text).toContain("Регистрация временно закрыта");
  });
});
