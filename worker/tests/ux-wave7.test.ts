import { describe, expect, it } from "vitest";
import { Bot } from "grammy";
import { makeSql, seededRand, T0, makeFakeKv } from "./harness";
import { ensureSystemAccounts, register, setRole, balanceOf } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";
import { memFlagStore } from "../src/flags";
import { registerHandlers } from "../src/bot/handlers";
import { accrue } from "../src/domain/money";
import { createTask, submitTask } from "../src/domain/tasks";
import { createMarketLot, marketGross, moderateMarketLot, applyToMarketLot } from "../src/domain/market";
import { createReport, answerReport } from "../src/domain/reports";

const TOKEN = "123456:TESTTOKEN";
const BOT_INFO = { id: 1, is_bot: true, first_name: "test", username: "test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

interface Sent { chatId: unknown; text: string; reply_markup?: unknown }

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(77);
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
  bot.api.config.use(((_prev: unknown, method: string, payload: Record<string, any>) => {
    if (method === "sendMessage") sent.push({ chatId: payload.chat_id, text: payload.text ?? "", reply_markup: payload.reply_markup });
    if (method === "editMessageText") edited.push({ chatId: payload.chat_id, text: payload.text ?? "", reply_markup: payload.reply_markup });
    if (method === "answerCallbackQuery") answers.push(String(payload.text ?? ""));
    return Promise.resolve({ ok: true, result: true });
  }) as never);
  registerHandlers(bot, { sql, flags, kv: makeFakeKv(() => T0), settings: { ...DEFAULT_SETTINGS }, rand, testMode: false });
  return { sql, rand, owner, admin, user, user2, flags, bot, sent, edited, answers };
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

const caps = { capMonth: 1000000, capDay: 1000000, capSeason: 10000000 };

describe("пункт 1+4: задания школы — один экран, листание, номер на кнопке", () => {
  it("/tasks шлёт одно сообщение; кнопки несут номер; при >3 заданиях есть листание", async () => {
    const { sql, bot, owner, user, sent } = await setup();
    for (let i = 0; i < 4; i++) {
      await createTask(sql, { small: [20, 50], medium: [50, 150], large: [150, 500] }, { title: `Задание ${i}`, description: null, price: 30, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: owner.id }, T0 + i);
    }
    const before = sent.length;
    await bot.handleUpdate(cmd(1, user.tg_id!, "/tasks"));
    // Ровно одно новое сообщение вместо четырёх.
    expect(sent.length - before).toBe(1);
    const view = sent[sent.length - 1]!;
    const markup = JSON.stringify(view.reply_markup);
    // Список по убыванию id: на первой странице задания 4, 3, 2.
    expect(markup).toContain("Откликнуться #4");
    expect(markup).toContain("task:apply:4");
    expect(markup).toContain("tasks_page:1");
    expect(view.text).toContain("Страница 1 из 2");
  });

  it("nav_tasks из /start: кнопки с номерами, листание редактирует то же сообщение", async () => {
    const { sql, bot, owner, user, edited } = await setup();
    for (let i = 0; i < 4; i++) {
      await createTask(sql, { small: [20, 50], medium: [50, 150], large: [150, 500] }, { title: `T${i}`, description: null, price: 30, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: owner.id }, T0 + i);
    }
    await bot.handleUpdate(cmd(1, user.tg_id!, "/start"));
    await bot.handleUpdate(callback(2, user.tg_id!, "nav_tasks"));
    expect(JSON.stringify(edited[edited.length - 1]!.reply_markup)).toContain("task:apply:");
    await bot.handleUpdate(callback(3, user.tg_id!, "tasks_page:1"));
    const page2 = edited[edited.length - 1]!;
    // Вторая страница — задание T0 (порядок по убыванию id).
    expect(page2.text).toContain("T0");
    expect(page2.text).not.toContain("T3");
    expect(JSON.stringify(page2.reply_markup)).toContain("nav_start"); // «Назад» сохраняется при листании
  });
});

describe("пункт 2: «История» в /myorders работает (ORDER BY 1 в UNION)", () => {
  it("клик mo_arch:0 после завершённого заказа показывает историю и «К активным»", async () => {
    const { sql, bot, owner, user, user2, edited } = await setup();
    await accrue(sql, caps, { toId: user.id, amount: 1000, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "w7seed1" }, T0);
    const lot = await createMarketLot(sql, { authorId: user.id, title: "Лот", description: "описание", price: 100, proofRequired: false, ts: T0 });
    await moderateMarketLot(sql, { lotId: lot.id, moderatorId: owner.id, approve: true, reason: null, ts: T0 + 1 });
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: user2.id, ts: T0 + 2 });
    expect(app.ok).toBe(true);
    const appr = await (await import("../src/domain/market")).approveMarketApplication(sql, { applicationId: app.ok ? app.applicationId : 0, authorId: user.id, feePercent: DEFAULT_SETTINGS.marketFeePercent, ts: T0 + 3 });
    expect(appr.ok).toBe(true);
    const m = await import("../src/domain/market");
    await m.deliverMarketOrder(sql, { orderId: appr.ok ? appr.orderId : 0, sellerId: user2.id, proofFileId: null, ts: T0 + 4 });
    await m.confirmMarketOrder(sql, { orderId: appr.ok ? appr.orderId : 0, buyerId: user.id, ts: T0 + 5 });

    await bot.handleUpdate(cmd(10, user.tg_id!, "/myorders"));
    await bot.handleUpdate(callback(11, user.tg_id!, "mo_arch:0"));
    const arch = edited[edited.length - 1]!;
    expect(arch.text).toContain("История заказов и заявок");
    expect(arch.text).toContain("завершён, выплачено");
    expect(JSON.stringify(arch.reply_markup)).toContain("mo:0:0:0:0"); // «К активным»
  });
});

describe("пункт 3: «Назад» в истории операций из /start", () => {
  it("hist:N несёт nav_start; листание — стрелками", async () => {
    const { sql, bot, user, sent, edited } = await setup();
    for (let i = 0; i < 8; i++) {
      await accrue(sql, caps, { toId: user.id, amount: 10, kind: "accrual", reason: `оп ${i}`, ref: null, actorId: null, opId: `w7h${i}` }, T0 + i);
    }
    await bot.handleUpdate(cmd(1, user.tg_id!, "/history"));
    const first = sent[sent.length - 1]!;
    const markup = JSON.stringify(first.reply_markup);
    expect(markup).toContain("nav_start"); // «Назад» в меню
    expect(markup).toContain("hist:1"); // ▶ на вторую страницу
    expect(markup).not.toContain('"text":"Дальше"');
    await bot.handleUpdate(callback(2, user.tg_id!, "hist:1"));
    expect(JSON.stringify(edited[edited.length - 1]!.reply_markup)).toContain("nav_start");
    // «Назад» возвращает в меню /start.
    await bot.handleUpdate(callback(3, user.tg_id!, "nav_start"));
    const menu = edited[edited.length - 1]!;
    expect(menu.text).toContain("ViTuCoin");
    expect(JSON.stringify(menu.reply_markup)).toContain("nav_tasks");
  });
});

describe("пункт 5: «Назад» в админ-менюшках /admin", () => {
  it("очередь откликов несёт admin_menu; клик возвращает к выбору очередей", async () => {
    const { sql, bot, owner, admin, user, edited } = await setup();
    const task = await createTask(sql, { small: [20, 50], medium: [50, 150], large: [150, 500] }, { title: "Афиша", description: null, price: 30, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    await submitTask(sql, { taskId: task.id, accountId: user.id, proofFileId: null, comment: "готово" }, T0 + 1);
    await bot.handleUpdate(cmd(1, admin.tg_id!, "/admin"));
    await bot.handleUpdate(callback(2, admin.tg_id!, "admin_queue:task_submissions"));
    const queue = edited[edited.length - 1]!;
    expect(queue.text).toContain("Афиша");
    expect(JSON.stringify(queue.reply_markup)).toContain("admin_menu");
    await bot.handleUpdate(callback(3, admin.tg_id!, "admin_menu"));
    const menu = edited[edited.length - 1]!;
    expect(menu.text).toContain("Административные очереди");
    expect(JSON.stringify(menu.reply_markup)).toContain("admin_queue:reports");
  });

  it("жалобы: фильтр по темам и карточка несут admin_menu", async () => {
    const { sql, bot, owner, user, edited, sent } = await setup();
    const rep = await createReport(sql, { accountId: user.id, tag: "перевод", text: "не дошёл", refKind: null, refId: null }, T0);
    await bot.handleUpdate(cmd(1, owner.tg_id!, "/reports"));
    await bot.handleUpdate(callback(2, owner.tg_id!, "reports:0:"));
    expect(JSON.stringify(edited[edited.length - 1]!.reply_markup)).toContain("admin_menu");
    await bot.handleUpdate(callback(3, owner.tg_id!, `report:${rep.id}`));
    expect(JSON.stringify(sent[sent.length - 1]!.reply_markup)).toContain("admin_menu");
    void answerReport;
  });

  it("/queue открывает то же меню очередей (группировка)", async () => {
    const { bot, admin, sent } = await setup();
    await bot.handleUpdate(cmd(1, admin.tg_id!, "/queue"));
    const menu = sent[sent.length - 1]!;
    expect(menu.text).toContain("Административные очереди");
    expect(JSON.stringify(menu.reply_markup)).toContain("admin_queue:rewards");
  });
});

describe("пункт 6: рынок разделён на задания (want) и услуги (offer)", () => {
  it("мастер из меню рынка: mn_kind:offer создаёт offer-лот", async () => {
    const { sql, bot, user, sent } = await setup();
    await bot.handleUpdate(cmd(1, user.tg_id!, "/market"));
    const menu = sent[sent.length - 1]!;
    expect(menu.text).toContain("Рынок участников");
    expect(JSON.stringify(menu.reply_markup)).toContain("mn_kind:offer");
    expect(JSON.stringify(menu.reply_markup)).toContain("market_page:0:want");

    await bot.handleUpdate(callback(2, user.tg_id!, "mn_kind:offer"));
    expect(sent[sent.length - 1]!.text).toContain("вы — исполнитель");
    await bot.handleUpdate(text(3, user.tg_id!, "Репетиторство по математике"));
    await bot.handleUpdate(text(4, user.tg_id!, "Помогу с домашкой"));
    await bot.handleUpdate(text(5, user.tg_id!, "50"));
    await bot.handleUpdate(callback(6, user.tg_id!, "mn_proof:0"));
    const lots = await sql.all<{ kind: string; title: string }>("SELECT kind, title FROM market_lots");
    expect(lots).toMatchObject([{ kind: "offer", title: "Репетиторство по математике" }]);
  });

  it("отклик на offer-лот: заказчик платит, эскроу зеркальное; тексты по ролям", async () => {
    const { sql, bot, owner, user, user2, sent } = await setup();
    await accrue(sql, caps, { toId: user2.id, amount: 500, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "w7seed2" }, T0);
    // user — автор услуги (исполнитель), user2 — заказчик.
    const lot = await createMarketLot(sql, { authorId: user.id, title: "Услуга", description: "сделаю", price: 100, proofRequired: false, ts: T0, kind: "offer" });
    await moderateMarketLot(sql, { lotId: lot.id, moderatorId: owner.id, approve: true, reason: null, ts: T0 + 1 });

    await bot.handleUpdate(callback(1, user2.tg_id!, `market_apply:${lot.id}`));
    // Ответ заказчику приходит раньше уведомления автору — ищем по chatId.
    const toBuyer = sent.filter((m) => String(m.chatId) === String(user2.tg_id));
    expect(toBuyer[toBuyer.length - 1]!.text).toContain("Запрос");
    expect(toBuyer[toBuyer.length - 1]!.text).toContain("исполнителю");
    // Автор-исполнитель получил уведомление «хочет заказать».
    expect(sent.some((m) => String(m.chatId) === String(user.tg_id) && m.text.includes("хочет заказать"))).toBe(true);

    // Автор одобряет: эскроу замораживается у ЗАКАЗЧИКА (user2) — валовая
    // сумма (net 100 + комиссия рынка 5%).
    await bot.handleUpdate(callback(2, user.tg_id!, "market_allow:1@mo:0:0:0:0"));
    expect(await balanceOf(sql, user2.id)).toBe(500 - marketGross(100, DEFAULT_SETTINGS.marketFeePercent));
    expect(await balanceOf(sql, user.id)).toBe(0);
    // Заказчик уведомлён про заморозку.
    expect(sent.some((m) => String(m.chatId) === String(user2.tg_id) && m.text.includes("заморожены"))).toBe(true);
    // Заказ создан с зеркальными ролями.
    const orders = await sql.all<{ buyer_id: number; seller_id: number; status: string }>("SELECT buyer_id, seller_id, status FROM market_orders");
    expect(orders[0]).toMatchObject({ buyer_id: user2.id, seller_id: user.id, status: "held" });
  });

  it("разделы рынка фильтруют want и offer", async () => {
    const { sql, bot, owner, user, user2, edited } = await setup();
    const want = await createMarketLot(sql, { authorId: user.id, title: "Нужен макет", description: "д", price: 40, proofRequired: false, ts: T0 });
    const offer = await createMarketLot(sql, { authorId: user2.id, title: "Пеку торты", description: "д", price: 60, proofRequired: false, ts: T0, kind: "offer" });
    await moderateMarketLot(sql, { lotId: want.id, moderatorId: owner.id, approve: true, reason: null, ts: T0 + 1 });
    await moderateMarketLot(sql, { lotId: offer.id, moderatorId: owner.id, approve: true, reason: null, ts: T0 + 2 });

    await bot.handleUpdate(callback(1, user.tg_id!, "market_page:0:want"));
    const wantView = edited[edited.length - 1]!;
    expect(wantView.text).toContain("Нужен макет");
    expect(wantView.text).not.toContain("Пеку торты");
    expect(JSON.stringify(wantView.reply_markup)).toContain("Взять задание");

    await bot.handleUpdate(callback(2, user.tg_id!, "market_page:0:offer"));
    const offerView = edited[edited.length - 1]!;
    expect(offerView.text).toContain("Пеку торты");
    expect(offerView.text).not.toContain("Нужен макет");
    expect(JSON.stringify(offerView.reply_markup)).toContain("Заказать #");
  });
});

describe("пункт 7: группировка команд", () => {
  it("/report — меню: новое обращение и мои обращения; /myreports жив", async () => {
    const { sql, bot, owner, user, sent, edited } = await setup();
    await bot.handleUpdate(cmd(1, user.tg_id!, "/report"));
    const menu = sent[sent.length - 1]!;
    expect(menu.text).toContain("Обращения к администрации");
    const markup = JSON.stringify(menu.reply_markup);
    expect(markup).toContain("rep_new");
    expect(markup).toContain("myrep:0");
    // «Новое обращение» открывает выбор темы.
    await bot.handleUpdate(callback(2, user.tg_id!, "rep_new"));
    expect(edited[edited.length - 1]!.text).toContain("О чём обращение?");
    // Полный путь подачи через меню.
    await bot.handleUpdate(callback(3, user.tg_id!, "rep_tag:0"));
    await bot.handleUpdate(text(4, user.tg_id!, "Перевод пропал"));
    const confirmation = sent[sent.length - 1]!;
    expect(confirmation.text).toMatch(/R-\d{6}/);
    // /myreports показывает созданное обращение.
    await bot.handleUpdate(cmd(5, user.tg_id!, "/myreports"));
    expect(sent[sent.length - 1]!.text).toContain("Перевод пропал");
    void answerReport; void owner;
  });

  it("/market_new — псевдоним: открывает то же меню рынка", async () => {
    const { bot, user, sent } = await setup();
    await bot.handleUpdate(cmd(1, user.tg_id!, "/market_new"));
    expect(sent[sent.length - 1]!.text).toContain("Рынок участников");
    expect(JSON.stringify(sent[sent.length - 1]!.reply_markup)).toContain("mn_kind:want");
  });

  it("/codes: листание по страницам, даты создания и истечения, метка ИСТЁК", async () => {
    const { sql, rand, bot, owner, sent, edited } = await setup();
    const { createCode } = await import("../src/domain/codes");
    // Реальное время: обработчик сравнивает expires_at с nowSec() (не T0).
    const now = Math.floor(Date.now() / 1000);
    // 10 кодов: 8 на первую страницу, 2 на вторую; первый короткий и созданный 2 ч назад — истёк.
    for (let i = 0; i < 10; i++) {
      await createCode(sql, rand, { kind: "promo", value: 50, maxActivations: 3, hours: i === 0 ? 1 : 48, label: null, createdBy: owner.id }, i === 0 ? now - 7200 : now + i);
    }
    await bot.handleUpdate(cmd(1, owner.tg_id!, "/codes"));
    const first = sent[sent.length - 1]!;
    const markup = JSON.stringify(first.reply_markup);
    expect(markup).toContain("codes_page:1");
    expect(first.text).toContain("Страница 1 из 2");
    expect(first.text).toContain("создан ");
    expect(first.text).toContain("действует до ");
    // listCodes сортирует по id DESC: первый созданный (истёкший) код — в конце списка, страница 2.
    await bot.handleUpdate(callback(2, owner.tg_id!, "codes_page:1"));
    const second = edited[edited.length - 1]!;
    expect(second.text).toContain("Страница 2 из 2");
    expect(second.text).toContain("ИСТЁК");
    expect(first.text).not.toContain("ИСТЁК");
    expect(JSON.stringify(second.reply_markup)).toContain("codes_page:0");
  });

  it("/task без аргументов — компактное меню с кнопкой создания", async () => {
    const { bot, admin, sent } = await setup();
    await bot.handleUpdate(cmd(1, admin.tg_id!, "/task"));
    const menu = sent[sent.length - 1]!;
    expect(menu.text).toContain("/task new");
    const markup = JSON.stringify(menu.reply_markup);
    expect(markup).toContain("task_new_btn");
    expect(markup).toContain("admin_queue:task_submissions");
    // Кнопка запускает мастер создания.
    await bot.handleUpdate(callback(2, admin.tg_id!, "task_new_btn"));
    expect(sent[sent.length - 1]!.text).toContain("Шаг 1");
  });
});
