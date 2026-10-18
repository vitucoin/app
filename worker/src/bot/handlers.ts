import { Bot, InlineKeyboard, InputFile, type Context } from "grammy";
import type { AccountRow, Sql } from "../types";
import { DomainError } from "../types";
import type { FlagStore, WizardState, WizardStore } from "../flags";
import { MODULES, d1WizardStore, dualWizardStore, kvWizardStore, memWizardStore } from "../flags";
import { allFlags, isModuleOn, setFlag } from "../flags";
import type { Settings } from "../settings";
import { listSettableKeys, setSetting } from "../settings";
import { fmtTs, nowSec } from "../time";
import { audit } from "../audit";
import {
  assertActive,
  assertModerator,
  assertOwner,
  canRepair,
  canUseTestGrant,
} from "../domain/roles";
import {
  balanceOf,
  deleteAccount,
  findById,
  findByLogin,
  findByTgId,
  register,
  ensureConfiguredOwner,
  setNick,
  setRole,
  systemAccountId,
} from "../domain/accounts";
import { accrue, correct, history, testGrant, transfer } from "../domain/money";
import { activateCode, codeActivations, createCode, deleteCode, listCodes } from "../domain/codes";
import { createTask, listOpenTasks, pendingSubmissions, pendingTaskRewards, reviewSubmission, submitTask, grantApprovedTaskReward } from "../domain/tasks";
import { answerReport, claimReport, closeReport, createReport, listReports, reportsOf } from "../domain/reports";
import { checkTransferRate, registerTransfer } from "../ratelimit";
import { telegramCreditNotifier } from "../notifications";
import { fmtAmount } from "../format";
import { escHtml, helpText, historyLine, myReportsText, profileText, reportAcceptedText, reportStatusLabel, roleLabel, startText } from "./text";
import { createMarketLot, listMarketLots, applyToMarketLot, approveMarketApplication, rejectMarketApplication, deliverMarketOrder, confirmMarketOrder, disputeMarketOrder, rateOrder, addMarketMessage, moderateMarketLot, resolveMarketDispute, closeMarketLot } from "../domain/market";
import { getProfile, rateSchool } from "../domain/profiles";
import { searchByLogin } from "../domain/search";
// qr-image генерирует PNG через zlib (без canvas) — работает в Workers с nodejs_compat.
// qrcode.toBuffer/toDataURL в workerd недоступны (browser-сборка, нет canvas).
// eslint-disable-next-line @typescript-eslint/no-var-requires
import qr from "qr-image";

export interface Deps {
  sql: Sql;
  flags: FlagStore;
  settings: Settings;
  rand: () => number;
  testMode: boolean;
  botToken?: string;
  wizards?: WizardStore;
  /** D1 для состояний мастеров: KV в итоге-согласованный и кнопки мастера терялись. */
  db?: D1Database;
  kv?: KVNamespace;
}

const caps = (s: Settings) => ({ capMonth: s.capMonth, capDay: s.capDay, capSeason: s.capSeason });

const fmt = fmtAmount;

/** F-022: единый текст рубильника рынка — пользовательские денежные операции рынка останавливаются. */
const MARKET_OFF_TEXT = "Рынок временно отключён: идут технические работы";

/** Категория задания выбирается автоматически по цене: диапазоны берутся из настроек. */
function categoryForPrice(price: number, s: Settings): "small" | "medium" | "large" | null {
  const [lo] = s.taskPriceSmall;
  const [, smallHi] = s.taskPriceSmall;
  const [, mediumHi] = s.taskPriceMedium;
  const [, hi] = s.taskPriceLarge;
  if (!Number.isInteger(price) || price < lo || price > hi) return null;
  if (price <= smallHi) return "small";
  if (price <= mediumHi) return "medium";
  return "large";
}

function priceBounds(s: Settings): { lo: number; hi: number } {
  return { lo: s.taskPriceSmall[0], hi: s.taskPriceLarge[1] };
}

/** Подтверждение выполнения без технических none/optional/required. */
const PROOF_LABEL: Record<string, string> = {
  required: "нужно фото",
  optional: "фото или текст",
  none: "без подтверждения",
};

function proofKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("Нужно фото", "tw_proof:required")
    .text("Фото или текст", "tw_proof:optional")
    .text("Не нужно", "tw_proof:none")
    .row();
}

function slotsKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("Без ограничения", "tw_slots:-")
    .text("1 участник", "tw_slots:1")
    .text("3 участника", "tw_slots:3")
    .text("5 участников", "tw_slots:5")
    .row();
}

/** Кнопки оценки 1–5 для заказа (order_rate) или участника (school_rate). */
function scoreKeyboard(prefix: string, id: number): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (let s = 1; s <= 5; s++) kb.text(String(s), `${prefix}:${id}:${s}`);
  return kb.row();
}

async function ensureUser(deps: Deps, tgId: number, nick: string | null, tgUsername: string | null): Promise<AccountRow> {
  const existing = await findByTgId(deps.sql, tgId);
  if (existing) return assertActive(await ensureConfiguredOwner(deps.sql, existing, nowSec()));
  if (!(await isModuleOn(deps.flags, "signup"))) throw new DomainError("Регистрация временно закрыта: идут технические работы");
  return register(deps.sql, deps.settings, deps.rand, { tgId, nick, tgUsername }, nowSec());
}

export function registerHandlers(bot: Bot, deps: Deps): void {
  const { sql, flags, settings } = deps;
  // Прод: состояния мастеров в D1 (сильная согласованность на чтение после записи).
  // Тесты и локальные прогоны — KV или in-memory store.
  // Мастера: D1 (сильная согласованность) + KV-страховка. В тестах без db/kv — mem.
  const wizards = deps.wizards ?? (deps.db && deps.kv ? dualWizardStore(deps.db, deps.kv) : deps.db ? d1WizardStore(deps.db) : deps.kv ? kvWizardStore(deps.kv) : memWizardStore());
  const wizGet = (chatId: number) => wizards.get(chatId);
  const wizPut = (chatId: number, st: WizardState) => wizards.put(chatId, st, 900);
  const wizDrop = (chatId: number) => wizards.delete(chatId);

  /** Отправить сообщение участнику напрямую; ошибка отправки не должна ронять обработчик. */
  async function notifyTg(tgId: number | null | undefined, text: string, kb?: InlineKeyboard): Promise<void> {
    if (tgId == null) return;
    try {
      await bot.api.sendMessage(tgId, text, kb ? { reply_markup: kb } : undefined);
    } catch (error) {
      console.error("notify failed:", String(error).slice(0, 200));
    }
  }

  /** Логины участников по их внутренним id — одним запросом, чтобы не показывать account_id. */
  async function loginMap(ids: number[]): Promise<Map<number, string>> {
    const uniq = [...new Set(ids)].filter((id) => Number.isInteger(id));
    if (!uniq.length) return new Map();
    const rows = await sql.all<{ id: number; login: string | null }>(
      `SELECT id, login FROM accounts WHERE id IN (${uniq.map(() => "?").join(",")})`,
      ...uniq,
    );
    return new Map(rows.map((r) => [r.id, r.login ?? `#${r.id}`]));
  }

  bot.command("start", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const ts = nowSec();
    // S1-F04: DomainError при закрытой регистрации раньше уходил в bot.catch —
    // новичок видел молчание. Теперь причина показывается прямо.
    let acc: AccountRow;
    try {
      acc = await ensureUser(deps, from.id, from.first_name ?? null, from.username ?? null);
    } catch (e) {
      if (e instanceof DomainError) return void (await ctx.reply(e.message));
      throw e;
    }
    const startParam = ctx.match?.toString().trim();
    let codeLine = "";
    if (startParam && (await isModuleOn(flags, "promo"))) {
      const r = await activateCode(sql, { ...caps(settings), qrOldPercent: settings.qrOldPercent, qrUsesPerAccount: settings.qrUsesPerAccount, qrNewUserHours: settings.qrNewUserHours }, { code: startParam, accountId: acc.id, accountCreatedAt: acc.created_at, opId: `start:${from.id}:${startParam}:${ts}` }, ts);
      codeLine = r.ok
        ? `\n\nКод активирован: +${fmt(r.amount)}${r.isNewUser ? "" : " (для зарегистрированных)"}`
        : `\n\nКод не сработал: ${r.reason}`;
    }
    // Приветствие объясняет новичку, зачем этот бот; логин и баланс считаются после активации кода.
    const kb = new InlineKeyboard();
    if (acc.login) kb.copyText("Скопировать логин", { text: acc.login }).row();
    kb.text("Мои виты", "me_menu").text("История", "hist:0").row()
      .text("Задания школы", "nav_tasks").text("Рынок", "nav_market").row()
      .text("Мои заказы и заявки", "nav_orders").text("Обращение", "nav_report").row()
      .text("Справка", "nav_help");
    await ctx.reply(`${startText(String(acc.login ?? ""), await balanceOf(sql, acc.id))}${codeLine}`, { parse_mode: "HTML", reply_markup: kb });
  });

  /** Навигация из приветствия: экраны заменяют текущее сообщение и имеют «Назад» в /start. */
  const navKb = (kb: InlineKeyboard): InlineKeyboard => {
    kb.row();
    kb.text("Назад", "nav_start");
    return kb;
  };

  bot.callbackQuery(/^nav_start$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const kb = new InlineKeyboard();
    if (acc.login) kb.copyText("Скопировать логин", { text: acc.login }).row();
    kb.text("Мои виты", "me_menu").text("История", "hist:0").row()
      .text("Задания школы", "nav_tasks").text("Рынок", "nav_market").row()
      .text("Мои заказы и заявки", "nav_orders").text("Обращение", "nav_report").row()
      .text("Справка", "nav_help");
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(startText(String(acc.login ?? ""), await balanceOf(sql, acc.id)), { parse_mode: "HTML", reply_markup: kb });
  });

  bot.callbackQuery(/^me_menu$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const balance = await balanceOf(sql, acc.id);
    const kb = new InlineKeyboard();
    if (acc.login) kb.copyText("Скопировать логин", { text: acc.login });
    kb.text("Изменить имя", "me_name");
    navKb(kb);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      [
        `Логин: ${acc.login ?? "—"}`,
        `Имя: ${acc.nick ?? "—"}`,
        `Роль: ${roleLabel(acc.role)}${acc.is_duty ? " (дежурный)" : ""}`,
        `Баланс: ${fmt(balance)}`,
      ].join("\n"),
      { reply_markup: kb },
    );
  });

  /** Задания школы: по TASKS_PAGE на страницу, кнопка отклика несёт номер задания. */
  const TASKS_PAGE = 3;

  async function tasksView(page: number): Promise<{ text: string; kb: InlineKeyboard }> {
    const rows = await listOpenTasks(sql, nowSec());
    const pages = Math.max(1, Math.ceil(rows.length / TASKS_PAGE));
    const p = Math.min(Math.max(0, page), pages - 1);
    const slice = rows.slice(p * TASKS_PAGE, p * TASKS_PAGE + TASKS_PAGE);
    const kb = new InlineKeyboard();
    const lines: string[] = [];
    if (!rows.length) lines.push("Открытых заданий сейчас нет. Загляните позже.");
    else {
      lines.push("Задания школы: выполните задание, пришлите доказательство — администрация проверит и начислит награду.");
      if (pages > 1) lines.push(`Страница ${p + 1} из ${pages}.`);
      for (const t of slice) {
        const slots = t.slots !== null ? `\nСвободных мест: ${Math.max(0, t.slots - t.taken_count)}` : "";
        lines.push(`\nЗадание #${t.id}: ${t.title}\n${t.description ?? ""}\nНаграда: ${fmt(t.price)}${slots}\nПодтверждение: ${PROOF_LABEL[t.proof] ?? t.proof}`);
        kb.text(`Откликнуться #${t.id}`, `task:apply:${t.id}`).row();
      }
      if (pages > 1) {
        if (p > 0) kb.text("◀", `tasks_page:${p - 1}`);
        kb.text(`${p + 1}/${pages}`, `tasks_page:${p}`);
        if (p + 1 < pages) kb.text("▶", `tasks_page:${p + 1}`);
        kb.row();
      }
    }
    navKb(kb);
    return { text: lines.join("\n"), kb };
  }

  bot.callbackQuery(/^tasks_page:(\d+)$/, async (ctx) => {
    if (!(await isModuleOn(flags, "tasks"))) return ctx.answerCallbackQuery("Задания временно отключены");
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const { text, kb } = await tasksView(Number(ctx.match![1]));
    await ctx.answerCallbackQuery("Обновлено");
    await ctx.editMessageText(text, { reply_markup: kb });
  });

  bot.callbackQuery(/^nav_tasks$/, async (ctx) => {
    const from = ctx.from; if (!from) return;
    if (!(await isModuleOn(flags, "tasks"))) return ctx.answerCallbackQuery("Задания временно отключены");
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const { text, kb } = await tasksView(0);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(text, { reply_markup: kb });
  });

  /**
   * Рынок разделён на два типа объявлений (пункт «ищущие и предоставляющие услуги»):
   * want — автор ищет исполнителя («Задание»), offer — автор предлагает услугу
   * («Услуга»). Список общий, листается по MARKET_PAGE, тип виден в заголовке
   * и в подписи кнопки действия.
   */
  const MARKET_PAGE = 3;

  function marketMenuKb(): InlineKeyboard {
    return new InlineKeyboard()
      .text("Задания: ищу исполнителя", "market_page:0:want").row()
      .text("Услуги: ищу заказчика", "market_page:0:offer").row()
      .text("Весь рынок", "market_page:0:all").row()
      .text("Разместить задание", "mn_kind:want").text("Разместить услугу", "mn_kind:offer").row()
      .text("Назад", "nav_start");
  }

  type MarketFilter = "all" | "want" | "offer";

  const MARKET_MENU_TEXT = [
    "Рынок участников: здесь школьники заказывают работы друг у друга и предлагают свои услуги.",
    "",
    "• Задания — автор ищет исполнителя и платит виты за работу.",
    "• Услуги — автор предлагает свою работу, заказчик откликается и платит виты.",
    "",
    "Что выбираете?",
  ].join("\n");

  async function marketView(page: number, filter: MarketFilter = "all"): Promise<{ text: string; kb: InlineKeyboard }> {
    const all = await listMarketLots(sql);
    const rows = filter === "all"
      ? [...all.filter((l) => l.kind !== "offer"), ...all.filter((l) => l.kind === "offer")]
      : all.filter((l) => (filter === "offer" ? l.kind === "offer" : l.kind !== "offer"));
    const pages = Math.max(1, Math.ceil(rows.length / MARKET_PAGE));
    const p = Math.min(Math.max(0, page), pages - 1);
    const slice = rows.slice(p * MARKET_PAGE, p * MARKET_PAGE + MARKET_PAGE);
    const kb = new InlineKeyboard();
    const lines: string[] = [];
    const emptyText = filter === "want" ? "Заданий пока нет: никто не ищет исполнителя."
      : filter === "offer" ? "Услуг пока нет: никто не предлагает работу."
      : "На рынке пока нет заданий и услуг. Предложить своё — кнопка ниже.";
    if (!rows.length) lines.push(emptyText);
    else {
      const authors = await loginMap(slice.map((r) => r.author_id));
      if (pages > 1) lines.push(`Страница ${p + 1} из ${pages}.`);
      for (const lot of slice) {
        const isOffer = lot.kind === "offer";
        const who = isOffer ? "Исполнитель" : "Заказчик";
        lines.push(`${isOffer ? "Услуга" : "Задание"} #${lot.id}: ${lot.title}\n${lot.description}\nЦена: ${fmt(lot.price)} · ${who}: ${authors.get(lot.author_id) ?? "—"}${lot.proof_required ? "\nПонадобится фото или видео результата" : ""}`);
        kb.text(isOffer ? `Заказать #${lot.id}` : `Взять задание #${lot.id}`, `market_apply:${lot.id}`).row();
      }
      if (pages > 1) {
        if (p > 0) kb.text("◀", `market_page:${p - 1}:${filter}`);
        kb.text(`${p + 1}/${pages}`, `market_page:${p}:${filter}`);
        if (p + 1 < pages) kb.text("▶", `market_page:${p + 1}:${filter}`);
        kb.row();
      }
    }
    // Смена раздела без возврата в меню, затем меню и «Назад» в /start.
    if (filter !== "all") kb.text(filter === "want" ? "Услуги: ищу заказчика" : "Задания: ищу исполнителя", `market_page:0:${filter === "want" ? "offer" : "want"}`);
    else kb.text("Разделы рынка", "mn_menu_sections");
    kb.row();
    kb.text("Меню рынка", "mn_menu").row();
    navKb(kb);
    return { text: lines.join("\n\n"), kb };
  }

  bot.callbackQuery(/^market_page:(\d+)(?::(all|want|offer))?$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const { text, kb } = await marketView(Number(ctx.match![1]), (ctx.match![2] ?? "all") as MarketFilter);
    await ctx.answerCallbackQuery("Обновлено");
    try {
      await ctx.editMessageText(text, { reply_markup: kb });
    } catch {
      await ctx.reply(text, { reply_markup: kb });
    }
  });

  /** Быстрый переключатель разделов: тот же рынок, другая вкладка. */
  bot.callbackQuery(/^mn_menu_sections$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard()
      .text("Задания: ищу исполнителя", "market_page:0:want").row()
      .text("Услуги: ищу заказчика", "market_page:0:offer").row()
      .text("Весь рынок", "market_page:0:all").row()
      .text("Назад", "mn_menu");
    await ctx.editMessageText("Разделы рынка: задания — авторы ищут исполнителя, услуги — авторы предлагают свою работу.", { reply_markup: kb });
  });

  bot.callbackQuery(/^mn_menu$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    await ctx.answerCallbackQuery();
    try {
      await ctx.editMessageText(MARKET_MENU_TEXT, { reply_markup: marketMenuKb() });
    } catch {
      await ctx.reply(MARKET_MENU_TEXT, { reply_markup: marketMenuKb() });
    }
  });

  bot.callbackQuery(/^nav_market$/, async (ctx) => {
    const from = ctx.from; if (!from) return;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const { text, kb } = await marketView(0);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(text, { reply_markup: kb });
  });

  bot.callbackQuery(/^nav_orders$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const { text, kb } = await myOrdersView(acc, moPages());
    navKb(kb);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
  });

  bot.callbackQuery(/^nav_report$/, async (ctx) => {
    const from = ctx.from; if (!from) return;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    if (!(await isModuleOn(flags, "reports"))) return ctx.answerCallbackQuery("Приём обращений временно отключён");
    const kb = new InlineKeyboard();
    settings.reportTags.forEach((tag, i) => {
      kb.text(tag, `rep_tag:${i}`).row();
    });
    navKb(kb);
    await wizPut(from.id, { kind: "report", step: 0, data: {} });
    await ctx.answerCallbackQuery();
    await ctx.editMessageText("О чём обращение? Выберите тему:", { reply_markup: kb });
  });

  bot.callbackQuery(/^nav_help$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const kb = navKb(new InlineKeyboard());
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(helpText(acc.role, deps.testMode), { parse_mode: "HTML", reply_markup: kb });
  });

  bot.command("me", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    const balance = await balanceOf(sql, acc.id);
    const kb = new InlineKeyboard();
    if (acc.login) kb.copyText("Скопировать логин", { text: acc.login });
    kb.text("Изменить имя", "me_name");
    await ctx.reply(
      [
        `Логин: ${acc.login ?? "—"}`,
        `Имя: ${acc.nick ?? "—"}`,
        `Роль: ${roleLabel(acc.role)}${acc.is_duty ? " (дежурный)" : ""}`,
        `Баланс: ${fmt(balance)}`,
        "",
        "Логин — ваш адрес для переводов: назовите его отправителю. Логин изменить нельзя, имя — можно.",
      ].join("\n"),
      { reply_markup: kb },
    );
  });

  bot.callbackQuery(/^me_name$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    await wizPut(ctx.from.id, { kind: "me_name", step: 0, data: {} });
    await ctx.answerCallbackQuery();
    await ctx.reply("Напишите новое имя одним сообщением (до 64 символов). Логин останется прежним.");
  });

  /** История денег: страница по HISTORY_PAGE операций, листается кнопками. */
  const HISTORY_PAGE = 6;

  async function historyView(acc: AccountRow, page: number): Promise<{ text: string; kb: InlineKeyboard }> {
    const p = Math.max(0, page);
    const rows = await history(sql, acc.id, HISTORY_PAGE + 1, p * HISTORY_PAGE);
    const slice = rows.slice(0, HISTORY_PAGE);
    const counterparties = await loginMap(slice.filter((r) => r.counterparty != null).map((r) => r.counterparty!));
    const kb = new InlineKeyboard();
    // Листание — стрелками: слово «Назад» оставлено только за возвратом в меню.
    if (p > 0) kb.text("◀", `hist:${p - 1}`);
    if (rows.length > HISTORY_PAGE) kb.text("▶", `hist:${p + 1}`);
    if (kb.inline_keyboard.length) kb.row();
    kb.text("Обновить", `hist:${p}`);
    // «Назад» встроена в само представление: листание и обновление не теряют её.
    navKb(kb);
    const text = slice.length
      ? [`Операции, страница ${p + 1}:`, ...slice.map((r) => historyLine({ ...r, counterpartyLogin: r.counterparty != null ? counterparties.get(r.counterparty) ?? null : null }))].join("\n")
      : "Операций пока нет.";
    return { text, kb };
  }

  bot.command("history", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    const { text, kb } = await historyView(acc, 0);
    await ctx.reply(text, { reply_markup: kb });
  });

  bot.callbackQuery(/^hist:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const { text, kb } = await historyView(acc, Number(ctx.match![1]));
    // Ответ до правки: при неизменном тексте editMessageText бросает
    // «message is not modified», и крутилка на кнопке иначе висит до таймаута.
    await ctx.answerCallbackQuery("Обновлено");
    await ctx.editMessageText(text, { reply_markup: kb });
  });

  async function sendStart(ctx: Context, acc: AccountRow): Promise<void> {
    const recent = await sql.all<{ login: string; nick: string | null }>(
      `SELECT a.login, a.nick FROM accounts a JOIN ledger l ON l.to_id = a.id
       WHERE l.from_id = ? AND a.deleted_at IS NULL AND a.login IS NOT NULL
       GROUP BY a.id ORDER BY MAX(l.ts) DESC LIMIT 5`,
      acc.id,
    );
    const kb = new InlineKeyboard();
    for (const r of recent) kb.text(r.nick ? `${r.login} · ${r.nick}` : r.login, `send_pick:${r.login}`).row();
    await wizPut(acc.tg_id!, { kind: "send", step: 0, data: {} });
    await ctx.reply(
      "Кому перевести виты? Напишите логин получателя — 6 символов, он виден у него в /me." +
        (recent.length ? " Или выберите из недавних:" : ""),
      kb.inline_keyboard.length ? { reply_markup: kb } : undefined,
    );
  }

  bot.command("send", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    const parts = (ctx.match?.toString() ?? "").trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return sendStart(ctx, acc);
    if (parts.length === 1) {
      await wizPut(from.id, { kind: "send", step: 1, data: { login: parts[0]! } });
      return ctx.reply(`Сколько витов перевести участнику ${parts[0]!.toUpperCase()}? Напишите целое число.`);
    }
    await doTransfer(deps, ctx, acc, parts[0]!, Number(parts[1]));
  });

  bot.callbackQuery(/^send_pick:([A-Z0-9]+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    await wizPut(ctx.from.id, { kind: "send", step: 1, data: { login: ctx.match[1]! } });
    await ctx.answerCallbackQuery();
    await ctx.reply(`Сколько витов перевести участнику ${ctx.match[1]}? Напишите целое число.`);
  });

  bot.command("promo", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    if (!(await isModuleOn(flags, "promo"))) return ctx.reply("Активация кодов временно отключена: идут технические работы, ваши виты на месте.");
    const code = (ctx.match?.toString() ?? "").trim();
    if (!code) {
      await wizPut(from.id, { kind: "promo", step: 0, data: {} });
      return ctx.reply("Отправьте код следующим сообщением. QR-код активируется сам — просто откройте ссылку.");
    }
    const ts = nowSec();
    const r = await activateCode(sql, { ...caps(settings), qrOldPercent: settings.qrOldPercent, qrUsesPerAccount: settings.qrUsesPerAccount, qrNewUserHours: settings.qrNewUserHours }, { code, accountId: acc.id, accountCreatedAt: acc.created_at, opId: `promo:${from.id}:${code}:${ts}` }, ts, deps.botToken ? telegramCreditNotifier(sql, deps.botToken) : undefined);
    await ctx.reply(r.ok ? `Код активирован: +${fmt(r.amount)}` : `Код не сработал: ${r.reason}`);
  });

  bot.command("tasks", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    if (!(await isModuleOn(flags, "tasks"))) return ctx.reply("Задания временно отключены.");
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    // Один экран с листанием вместо простыни сообщений (как админ-очереди).
    const { text, kb } = await tasksView(0);
    await ctx.reply(`${text}\n\nСтатус откликов — в /myorders.`, { reply_markup: kb });
  });

  bot.on("message:photo", async (ctx, next) => {
    const from = ctx.from;
    if (!from) return next();
    const st = await wizGet(from.id);
    if (!st || st.kind !== "task_apply") return next();
    const acc = await findByTgId(sql, from.id);
    if (!acc) return;
    const photo = "photo" in ctx.message ? ctx.message.photo : undefined;
    const file = photo?.at(-1)?.file_id ?? null;
    const comment = "text" in ctx.message && typeof ctx.message.text === "string" ? ctx.message.text.trim() : null;
    const taskId = Number(st.data.taskId);
    const result = await submitTask(sql, { taskId, accountId: acc.id, proofFileId: file, comment: comment === "-" ? null : comment }, nowSec());
    if (!result.ok) return ctx.reply(result.reason);
    await wizDrop(from.id);
    const task = (await sql.all<{ title: string }>("SELECT title FROM tasks WHERE id=?", taskId))[0]!;
    await ctx.reply(`Отклик отправлен на рассмотрение. Номер отклика: #${result.submissionId}. Решение придёт сюда сообщением, статус — в /myorders.`);
    const admins = await sql.all<{ tg_id: number }>("SELECT tg_id FROM accounts WHERE role IN ('owner','admin') AND deleted_at IS NULL AND tg_id IS NOT NULL");
    for (const admin of admins) await bot.api.sendMessage(admin.tg_id, `Новый отклик #${result.submissionId} на задание «${task.title}». Разобрать: /queue`);
  });

  bot.callbackQuery(/^task:apply:(\d+)$/, async (ctx) => {
    const from = ctx.from;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    if (!(await isModuleOn(flags, "tasks"))) return ctx.answerCallbackQuery("Задания временно отключены");
    const taskId = Number(ctx.match[1]);
    const taskRows = await sql.all<{ proof: string; title: string }>("SELECT proof, title FROM tasks WHERE id = ?", taskId);
    if (!taskRows[0]) return ctx.answerCallbackQuery("Задание не найдено");
    await wizPut(from.id, { kind: "task_apply", step: 0, data: { taskId: String(taskId) } });
    await ctx.answerCallbackQuery();
    await ctx.reply(
      taskRows[0].proof === "required"
        ? `Пришлите фото выполненного задания «${taskRows[0].title}».`
        : `Пришлите фото или напишите текстом, как выполнили задание «${taskRows[0].title}». Если доказательство не нужно, отправьте «-».`,
    );
  });

  /** Группировка: /report — единая точка входа (новое обращение + мои обращения). */
  bot.command("report", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    const kb = new InlineKeyboard()
      .text("Новое обращение", "rep_new").row()
      .text("Мои обращения", "myrep:0");
    await ctx.reply("Обращения к администрации: подайте новое или посмотрите свои прежние и ответы на них.", { reply_markup: kb });
  });

  bot.callbackQuery(/^rep_new$/, async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    if (!(await isModuleOn(flags, "reports"))) return ctx.answerCallbackQuery("Приём обращений временно отключён");
    const kb = new InlineKeyboard();
    settings.reportTags.forEach((tag, i) => {
      kb.text(tag, `rep_tag:${i}`).row();
    });
    await wizPut(from.id, { kind: "report", step: 0, data: {} });
    await ctx.answerCallbackQuery();
    await ctx.editMessageText("О чём обращение? Выберите тему:", { reply_markup: kb });
  });

  /** "Мои жалобы": страница истории обращений автора. Кнопки листают по PAGE_SIZE записей. */
  const MY_REPORTS_PAGE = 3;

  async function myReportsPage(acc: AccountRow, page: number): Promise<{ text: string; kb: InlineKeyboard }> {
    const rows = await reportsOf(sql, acc.id);
    const from = Math.max(0, page) * MY_REPORTS_PAGE;
    const slice = rows.slice(from, from + MY_REPORTS_PAGE);
    const kb = new InlineKeyboard();
    if (page > 0) kb.text("Назад", `myrep:${page - 1}`).row();
    if (from + MY_REPORTS_PAGE < rows.length) kb.text("Дальше", `myrep:${page + 1}`).row();
    return { text: myReportsText(slice), kb };
  }

  bot.command("myreports", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    const { text, kb } = await myReportsPage(acc, 0);
    await ctx.reply(text, kb.inline_keyboard.length ? { reply_markup: kb } : undefined);
  });

  bot.callbackQuery(/^myrep:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const { text, kb } = await myReportsPage(acc, Number(ctx.match![1]));
    await ctx.answerCallbackQuery("Обновлено");
    await ctx.editMessageText(text, kb.inline_keyboard.length ? { reply_markup: kb } : undefined);
  });

  /**
   * Уведомление администрации. Кнопка — по смыслу события (открыть жалобу,
   * посмотреть объявление), а не дежурные «Жалобы» ко всему подряд.
   */
  async function notifyAdmins(text: string, kb?: InlineKeyboard): Promise<void> {
    const admins = await sql.all<{ tg_id: number }>("SELECT tg_id FROM accounts WHERE role IN ('admin','owner') AND tg_id IS NOT NULL AND deleted_at IS NULL");
    const configuredChat = Number(settings.adminChatId);
    const recipients = new Set(admins.map((admin) => admin.tg_id));
    if (Number.isSafeInteger(configuredChat) && configuredChat !== 0) recipients.add(configuredChat);
    for (const chatId of recipients) {
      try { await bot.api.sendMessage(chatId, text, kb ? { reply_markup: kb } : undefined); } catch (error) { console.error("admin notification failed:", String(error).slice(0, 200)); }
    }
  }

  bot.command("reports", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try { assertModerator(acc); } catch (e) { return ctx.reply((e as Error).message); }
    const kb = new InlineKeyboard();
    settings.reportTags.forEach((tag) => kb.text(tag, `reports:0:${tag}`).row());
    kb.text("Все", "reports:0:");
    await ctx.reply("Жалобы по темам. Выберите фильтр:", { reply_markup: kb });
  });

  bot.callbackQuery(/^reports:(\d+):([^]*)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    const page = Number(ctx.match![1]);
    const tag = ctx.match![2] || null;
    const rows = await listReports(sql, "new", tag, page, 3);
    const kb = new InlineKeyboard();
    for (const r of rows) kb.text(`#${r.number} ${r.tag}`, `report:${r.id}`).row();
    if (page > 0) kb.text("◀", `reports:${page - 1}:${tag ?? ""}`);
    if (rows.length === 3) kb.text("▶", `reports:${page + 1}:${tag ?? ""}`);
    if (page > 0 || rows.length === 3) kb.row();
    kb.text("Назад", "admin_menu");
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(rows.map((r) => `${r.number} [${r.tag}] ${r.text ?? ""}`).join("\n") || "Новых жалоб нет.", { reply_markup: kb });
  });

  bot.callbackQuery(/^report:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    const rows = await sql.all<{ number: string; tag: string; text: string | null; status: string }>("SELECT number, tag, text, status FROM reports WHERE id = ?", Number(ctx.match![1]));
    const r = rows[0];
    if (!r) return ctx.answerCallbackQuery("Жалоба не найдена");
    const kb = new InlineKeyboard().text("Взять в работу", `report_claim:${ctx.match![1]}`).row().text("Ответить", `report_answer:${ctx.match![1]}`).row().text("Закрыть", `report_close:${ctx.match![1]}`).row().text("Назад", "admin_menu");
    await ctx.reply(`Жалоба ${r.number}\nТема: ${r.tag}\n${r.text ?? ""}\nСтатус: ${reportStatusLabel(r.status)}`, { reply_markup: kb });
    await ctx.answerCallbackQuery();
  });

  bot.callbackQuery(/^report_claim:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return;
    try { assertModerator(acc); const r = await claimReport(sql, Number(ctx.match![1]), acc.id, nowSec()); await ctx.answerCallbackQuery(`Обращение ${r.number} взято в работу`); }
    catch (e) { await ctx.answerCallbackQuery((e as Error).message); }
  });

  bot.callbackQuery(/^report_answer:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return;
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    await wizPut(ctx.from.id, { kind: "report_answer", step: 0, data: { reportId: ctx.match![1]! } });
    await ctx.answerCallbackQuery(); await ctx.reply("Напишите ответ участнику одним сообщением. Он получит его личным уведомлением.");
  });

  bot.callbackQuery(/^report_close:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return;
    try { assertModerator(acc); const r = await closeReport(sql, Number(ctx.match![1]), acc.id, nowSec()); await ctx.answerCallbackQuery(`Обращение ${r.number} закрыто`); }
    catch (e) { await ctx.answerCallbackQuery((e as Error).message); }
  });

  bot.callbackQuery(/^rep_tag:(\d+)$/, async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const idx = Number(ctx.match![1]);
    const tag = settings.reportTags[idx];
    if (!tag) return ctx.answerCallbackQuery("Неизвестная тема");
    await wizPut(from.id, { kind: "report", step: 1, data: { tag } });
    await ctx.answerCallbackQuery(tag);
    await ctx.reply("Опишите проблему одним сообщением. Администрация получит обращение и ответит сюда.");
  });

  // --- рынок заданий участников ---

  bot.command("market", async (ctx) => {
    const from = ctx.from; if (!from) return;
    const acc = await findByTgId(sql, from.id); if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    // Группировка команд: /market — единая точка входа (смотреть, разместить
    // задание, разместить услугу), /market_new оставлен псевдонимом.
    await ctx.reply(MARKET_MENU_TEXT, { reply_markup: marketMenuKb() });
  });

  bot.callbackQuery(/^market_apply:(\d+)$/, async (ctx) => {
    const applicant = await findByTgId(sql, ctx.from.id);
    if (!applicant) return ctx.answerCallbackQuery("Сначала /start");
    // F-022: рубильник рынка останавливает пользовательские операции.
    if (!(await isModuleOn(flags, "market"))) return ctx.answerCallbackQuery(MARKET_OFF_TEXT);
    const lotId = Number(ctx.match[1]);
    const result = await applyToMarketLot(sql, { lotId, applicantId: applicant.id, ts: nowSec() });
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const lotRow = (await sql.all<{ tg_id: number | null; title: string; login: string | null; kind: string }>(
      "SELECT a.tg_id, l.title, l.kind, p.login FROM market_lots l JOIN accounts a ON a.id = l.author_id JOIN accounts p ON p.id = ? WHERE l.id = ?",
      applicant.id, lotId,
    ))[0];
    const isOffer = lotRow?.kind === "offer";
    await ctx.answerCallbackQuery("Заявка отправлена");
    // Для offer-лота отклик — это заказ услуги у автора-исполнителя.
    await ctx.reply(isOffer
      ? `Запрос #${result.applicationId} отправлен исполнителю. Он решит, взять ли ваш заказ. Статус — в /myorders.`
      : `Заявка #${result.applicationId} отправлена заказчику. Он решит, кому доверить задание. Статус — в /myorders.`);
    if (lotRow?.tg_id) {
      await notifyTg(lotRow.tg_id, isOffer
        ? `Вашу услугу «${lotRow.title}» хочет заказать ${lotRow.login ?? "участник"} (запрос #${result.applicationId}). Разрешить или отклонить — в /myorders.`
        : `На ваше задание «${lotRow.title}» пришла заявка #${result.applicationId} от ${lotRow.login ?? "участника"}. Разрешить или отклонить — в /myorders.`);
    }
  });

  bot.on(["message:photo", "message:video"], async (ctx) => {
    const from = ctx.from; if (!from) return;
    const state = await wizGet(from.id); if (!state || state.kind !== "market_delivery") return;
    // F-022: доставка работы — денежная операция рынка, рубильник её останавливает.
    if (!(await isModuleOn(flags, "market"))) return ctx.reply(MARKET_OFF_TEXT);
    const acc = await findByTgId(sql, from.id); if (!acc) return;
    const fileId = "photo" in ctx.message ? ctx.message.photo?.at(-1)?.file_id : "video" in ctx.message ? ctx.message.video.file_id : null;
    const orderId = Number(state.data.orderId);
    const result = await deliverMarketOrder(sql, { orderId, sellerId: acc.id, proofFileId: fileId ?? null, ts: nowSec() });
    if (!result.ok) return ctx.reply(result.reason);
    await wizDrop(from.id);
    const order = (await sql.all<{ buyer_tg: number | null; lot_id: number }>("SELECT a.tg_id buyer_tg, o.lot_id FROM market_orders o JOIN accounts a ON a.id=o.buyer_id WHERE o.id=?", orderId))[0];
    if (order) {
      await addMarketMessage(sql, { lotId: order.lot_id, orderId, senderId: acc.id, kind: "photo" in ctx.message ? "photo" : "video", body: null, fileId: fileId ?? null, ts: nowSec() });
      const kb = new InlineKeyboard().text("Принять работу", `market_confirm:${orderId}`).row().text("Открыть спор", `market_dispute_wiz:${orderId}`);
      await notifyTg(order.buyer_tg, `Исполнитель прислал работу по заказу #${orderId}. Примите её или откройте спор.`, kb);
    }
    return ctx.reply(`Работа по заказу #${orderId} отправлена заказчику. Как только он её примет, виты поступят на ваш счёт.`);
  });

  /**
   * /myorders: заявки, заказы и отклики постранично (по 3 в разделе) и с обновлением
   * на месте: действия и листание редактируют то же сообщение, а не плодят новые.
   * Номера страниц разделов живут в callback-данных кнопок (mo:<inc>:<ord>:<out>:<sub>).
   */
  const MO_PAGE = 3;

  interface MoPages { inc: number; ord: number; out: number; sub: number }
  const moPages = (raw?: string): MoPages => {
    const [inc = 0, ord = 0, out = 0, sub = 0] = (raw ?? "").split(":").map(Number);
    const norm = (n: number) => (Number.isInteger(n) && n > 0 ? n : 0);
    return { inc: norm(inc), ord: norm(ord), out: norm(out), sub: norm(sub) };
  };
  const moData = (p: MoPages) => `mo:${p.inc}:${p.ord}:${p.out}:${p.sub}`;

  async function myOrdersView(acc: AccountRow, p: MoPages): Promise<{ text: string; kb: InlineKeyboard }> {
    const incoming = await sql.all<{ id: number; lot_id: number; title: string; login: string | null; kind: string }>(
      `SELECT a.id, a.lot_id, l.title, l.kind, p.login FROM market_applications a
       JOIN market_lots l ON l.id = a.lot_id JOIN accounts p ON p.id = a.applicant_id
       WHERE l.author_id = ? AND a.status = 'pending' ORDER BY a.id LIMIT 100`,
      acc.id,
    );
    const orders = await sql.all<{ id: number; status: string; amount: number; fee: number; title: string; buyer_id: number; seller_id: number; buyer_login: string | null; seller_login: string | null }>(
      `SELECT o.id, o.status, o.amount, o.fee, l.title, o.buyer_id, o.seller_id, b.login AS buyer_login, s.login AS seller_login
       FROM market_orders o JOIN market_lots l ON l.id = o.lot_id
       JOIN accounts b ON b.id = o.buyer_id JOIN accounts s ON s.id = o.seller_id
       WHERE (o.buyer_id = ? OR o.seller_id = ?) AND o.status IN ('held','delivered','disputed') ORDER BY o.id DESC LIMIT 100`,
      acc.id, acc.id,
    );
    const outgoing = await sql.all<{ id: number; title: string; status: string; reject_reason: string | null }>(
      `SELECT a.id, l.title, a.status, a.reject_reason FROM market_applications a JOIN market_lots l ON l.id = a.lot_id
       WHERE a.applicant_id = ? ORDER BY a.id DESC LIMIT 100`,
      acc.id,
    );
    const taskSubs = await sql.all<{ id: number; title: string; status: string; reject_reason: string | null }>(
      `SELECT s.id, t.title, s.status, s.reject_reason FROM task_submissions s JOIN tasks t ON t.id = s.task_id
       WHERE s.account_id = ? ORDER BY s.id DESC LIMIT 100`,
      acc.id,
    );

    const sections: string[] = [];
    const kb = new InlineKeyboard();
    const pageButtons = (total: number, page: number, make: (n: number) => string) => {
      const pages = Math.ceil(total / MO_PAGE);
      if (pages <= 1) return;
      if (page > 0) kb.text("Назад", make(page - 1));
      kb.text(`${page + 1}/${pages}`, make(page));
      if (page + 1 < pages) kb.text("Дальше", make(page + 1));
      kb.row();
    };

    if (incoming.length) {
      sections.push("<b>Заявки на ваши задания и услуги</b>");
      const slice = incoming.slice(p.inc * MO_PAGE, p.inc * MO_PAGE + MO_PAGE);
      for (const a of slice) {
        // offer: откликнувшийся хочет ЗАКАЗАТЬ услугу автора; want: исполнитель хочет взять задание.
        sections.push(a.kind === "offer"
          ? `Запрос #${a.id} на вашу услугу «${escHtml(a.title)}» от ${escHtml(a.login ?? "участника")}. При одобрении виты заказчика заморозятся до приёмки работы.`
          : `Заявка #${a.id} на «${escHtml(a.title)}» от ${escHtml(a.login ?? "участника")}`);
        kb.text(`Разрешить #${a.id}`, `market_allow:${a.id}@${moData(p)}`).text(`Отклонить #${a.id}`, `market_reject:${a.id}@${moData(p)}`).row();
      }
      pageButtons(incoming.length, p.inc, (n) => `mo:${n}:${p.ord}:${p.out}:${p.sub}`);
    }

    if (orders.length) {
      sections.push("", "<b>Мои заказы в работе</b>");
      const slice = orders.slice(p.ord * MO_PAGE, p.ord * MO_PAGE + MO_PAGE);
      for (const o of slice) {
        const side = o.buyer_id === acc.id ? `заказчик, исполнитель ${escHtml(o.seller_login ?? "—")}` : `исполнитель, заказчик ${escHtml(o.buyer_login ?? "—")}`;
        const title = escHtml(o.title);
        const price = fmt(o.amount - o.fee);
        if (o.status === "held") {
          sections.push(`Заказ #${o.id} «${title}»: в работе (${side}). Оплата ${price} зарезервирована.`);
          if (o.seller_id === acc.id) kb.text(`Отправить работу #${o.id}`, `market_deliver:${o.id}`).row();
          if (o.buyer_id === acc.id) kb.text(`Открыть спор #${o.id}`, `market_dispute_wiz:${o.id}`).row();
        } else if (o.status === "delivered") {
          sections.push(`Заказ #${o.id} «${title}»: работа прислана (${side}).`);
          if (o.buyer_id === acc.id) kb.text(`Принять работу #${o.id}`, `market_confirm:${o.id}@${moData(p)}`).text(`Открыть спор #${o.id}`, `market_dispute_wiz:${o.id}`).row();
          else sections.push("Ждём, пока заказчик примет работу.");
        } else {
          sections.push(`Заказ #${o.id} «${title}»: спор, администрация разбирается.`);
        }
      }
      pageButtons(orders.length, p.ord, (n) => `mo:${p.inc}:${n}:${p.out}:${p.sub}`);
    }

    const pendingOut = outgoing.filter((a) => a.status === "pending");
    if (pendingOut.length) {
      sections.push("", "<b>Мои заявки на чужие задания</b>");
      const slice = pendingOut.slice(p.out * MO_PAGE, p.out * MO_PAGE + MO_PAGE);
      for (const a of slice) sections.push(`Заявка #${a.id} на «${escHtml(a.title)}»: ожидает решения заказчика.`);
      pageButtons(pendingOut.length, p.out, (n) => `mo:${p.inc}:${p.ord}:${n}:${p.sub}`);
    }

    const pendingSubs = taskSubs.filter((s) => s.status === "pending");
    if (pendingSubs.length) {
      sections.push("", "<b>Мои отклики на рассмотрении</b>");
      const slice = pendingSubs.slice(p.sub * MO_PAGE, p.sub * MO_PAGE + MO_PAGE);
      for (const s of slice) sections.push(`Отклик #${s.id} на «${escHtml(s.title)}»: на рассмотрении.`);
      pageButtons(pendingSubs.length, p.sub, (n) => `mo:${p.inc}:${p.ord}:${p.out}:${n}`);
    }

    if (!sections.length) sections.push("Активных заказов и заявок пока нет. Задания школы — в /tasks, задания участников — в /market.");
    kb.text("Обновить", moData(p)).row();
    const doneCount = (await sql.all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM market_orders WHERE (buyer_id = ? OR seller_id = ?) AND status IN ('released','refunded')",
      acc.id, acc.id,
    ))[0]?.n ?? 0;
    const resolved = outgoing.filter((a) => a.status !== "pending").length + doneCount + taskSubs.filter((s) => s.status !== "pending").length;
    kb.text(resolved ? `История (${resolved})` : "История", "mo_arch:0");
    return { text: sections.join("\n"), kb };
  }

  /** История завершённых заказов, заявок и откликов: отдельно, чтобы не висела в основном экране. */
  async function myOrdersArchive(acc: AccountRow, page: number): Promise<{ text: string; kb: InlineKeyboard }> {
    const rows = await sql.all<{ id: number; kind: string; title: string; status: string; reject_reason: string | null; amount: number; fee: number }>(
      `SELECT o.id, 'order' AS kind, l.title, o.status, NULL AS reject_reason, o.amount, o.fee
       FROM market_orders o JOIN market_lots l ON l.id = o.lot_id
       WHERE (o.buyer_id = ? OR o.seller_id = ?) AND o.status IN ('released','refunded')
       UNION ALL
       SELECT a.id, 'application' AS kind, l.title, a.status, a.reject_reason, 0 AS amount, 0 AS fee
       FROM market_applications a JOIN market_lots l ON l.id = a.lot_id
       WHERE a.applicant_id = ? AND a.status IN ('approved','rejected')
       UNION ALL
       SELECT s.id, 'submission' AS kind, t.title, s.status, s.reject_reason, 0 AS amount, 0 AS fee
       FROM task_submissions s JOIN tasks t ON t.id = s.task_id
       WHERE s.account_id = ? AND s.status IN ('approved','rejected')
       ORDER BY 1 DESC LIMIT 100`,
      acc.id, acc.id, acc.id, acc.id,
    );
    const p = Math.max(0, page);
    const slice = rows.slice(p * MO_PAGE, p * MO_PAGE + MO_PAGE);
    const label: Record<string, string> = {
      released: "завершён, выплачено",
      refunded: "отменён, деньги вернулись заказчику",
      approved: "одобрена",
      rejected: "отклонена",
    };
    const lines = slice.map((r) => {
      const why = r.status === "rejected"
        ? r.reject_reason ? ` Причина: ${escHtml(r.reject_reason)}.` : " Отклонивший отказался комментировать отказ."
        : "";
      if (r.kind === "order") return `Заказ #${r.id} «${escHtml(r.title)}»: ${label[r.status] ?? r.status} ${fmt(r.amount - r.fee)}.`;
      if (r.kind === "application") return `Заявка #${r.id} на «${escHtml(r.title)}»: ${label[r.status] ?? r.status}.${why}`;
      return `Отклик #${r.id} на «${escHtml(r.title)}»: ${label[r.status] ?? r.status}.${why}`;
    });
    const kb = new InlineKeyboard();
    if (p > 0) kb.text("Назад", `mo_arch:${p - 1}`);
    if (rows.length > (p + 1) * MO_PAGE) kb.text("Дальше", `mo_arch:${p + 1}`);
    if (p > 0 || rows.length > (p + 1) * MO_PAGE) kb.row();
    kb.text("К активным", "mo:0:0:0:0");
    return { text: lines.length ? ["<b>История заказов и заявок</b>", ...lines].join("\n") : "Истории пока нет.", kb };
  }

  bot.callbackQuery(/^mo_arch:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const { text, kb } = await myOrdersArchive(acc, Number(ctx.match![1]));
    await ctx.answerCallbackQuery("Обновлено");
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
  });

  bot.callbackQuery(/^mo:(\d+):(\d+):(\d+):(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const { text, kb } = await myOrdersView(acc, moPages(ctx.callbackQuery.data.replace(/^mo:/, "")));
    await ctx.answerCallbackQuery("Обновлено");
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
  });

  bot.command("myorders", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    const { text, kb } = await myOrdersView(acc, moPages());
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
  });

  bot.callbackQuery(/^market_deliver:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    // F-022: рубильник рынка.
    if (!(await isModuleOn(flags, "market"))) return ctx.answerCallbackQuery(MARKET_OFF_TEXT);
    const orderId = Number(ctx.match[1]);
    const order = (await sql.all<{ seller_id: number; status: string; proof_required: number }>(
      "SELECT o.seller_id, o.status, l.proof_required FROM market_orders o JOIN market_lots l ON l.id = o.lot_id WHERE o.id = ?", orderId,
    ))[0];
    if (!order || order.seller_id !== acc.id) return ctx.answerCallbackQuery("Это не ваш заказ");
    if (order.status !== "held") return ctx.answerCallbackQuery("Заказ уже отправлен или закрыт");
    await wizPut(ctx.from.id, { kind: "market_delivery", step: 0, data: { orderId: String(orderId) } });
    await ctx.answerCallbackQuery();
    await ctx.reply(
      order.proof_required
        ? `Пришлите фото или видео выполненной работы по заказу #${orderId}.`
        : `Пришлите фото или видео работы по заказу #${orderId}, либо напишите текстом, что сделано (или отправьте «-»).`,
    );
  });

  bot.callbackQuery(/^market_confirm:(\d+)(?:@(.+))?$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    // F-022: приёмка работы двигает эскроу — рубильник останавливает.
    if (!(await isModuleOn(flags, "market"))) return ctx.answerCallbackQuery(MARKET_OFF_TEXT);
    const orderId = Number(ctx.match[1]);
    const source = parseSource(ctx.match[2]);
    const result = await confirmMarketOrder(sql, { orderId, buyerId: acc.id, ts: nowSec() });
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const seller = (await sql.all<{ tg_id: number | null }>("SELECT a.tg_id FROM market_orders o JOIN accounts a ON a.id = o.seller_id WHERE o.id = ?", orderId))[0];
    await notifyTg(seller?.tg_id, `Заказ #${orderId} завершён: вам выплачено ${fmt(result.amount)}. Оцените заказчика (1 — плохо, 5 — отлично):`, scoreKeyboard("order_rate", orderId));
    await replyOrRefresh(ctx, source, `Работа принята. Исполнителю выплачено ${fmt(result.amount)}.`);
    await ctx.reply("Оцените исполнителя (1 — плохо, 5 — отлично):", { reply_markup: scoreKeyboard("order_rate", orderId) });
  });

  bot.callbackQuery(/^market_dispute_wiz:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    // F-022: рубильник рынка — спор открывает пользователь.
    if (!(await isModuleOn(flags, "market"))) return ctx.answerCallbackQuery(MARKET_OFF_TEXT);
    const orderId = Number(ctx.match[1]);
    const order = (await sql.all<{ buyer_id: number; seller_id: number; status: string }>("SELECT buyer_id, seller_id, status FROM market_orders WHERE id = ?", orderId))[0];
    if (!order || (order.buyer_id !== acc.id && order.seller_id !== acc.id)) return ctx.answerCallbackQuery("Нет доступа к заказу");
    if (!["held", "delivered"].includes(order.status)) return ctx.answerCallbackQuery("Спор по этому заказу уже закрыт");
    await wizPut(ctx.from.id, { kind: "market_dispute", step: 0, data: { orderId: String(orderId) } });
    await ctx.answerCallbackQuery();
    await ctx.reply(`Опишите причину спора по заказу #${orderId} одним сообщением. Администрация разберётся и решит, кому достанутся виты.`);
  });

  bot.callbackQuery(/^order_rate:(\d+):([1-5])$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const result = await rateOrder(sql, { orderId: Number(ctx.match[1]), raterId: acc.id, score: Number(ctx.match[2]), comment: null, ts: nowSec() });
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    await ctx.answerCallbackQuery("Оценка сохранена");
  });

  bot.callbackQuery(/^market_allow:(\d+)(?:@(.+))?$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    // F-022: одобрение заявки резервирует эскроу заказчика — рубильник останавливает.
    if (!(await isModuleOn(flags, "market"))) return ctx.answerCallbackQuery(MARKET_OFF_TEXT);
    const source = parseSource(ctx.match[2]);
    const result = await approveMarketApplication(sql, { applicationId: Number(ctx.match[1]), authorId: acc.id, feePercent: settings.marketFeePercent, ts: nowSec() });
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const applicant = (await sql.all<{ tg_id: number | null; kind: string }>("SELECT a.tg_id, l.kind FROM market_applications ap JOIN accounts a ON a.id = ap.applicant_id JOIN market_lots l ON l.id = ap.lot_id WHERE ap.id = ?", Number(ctx.match[1])))[0];
    // Для offer платит откликнувшийся (заказчик): уведомляем его об эскроу, автора — о старте работы.
    if (applicant?.kind === "offer") {
      await notifyTg(applicant.tg_id, `Исполнитель принял ваш заказ #${result.orderId}: виты заморожены до приёмки работы. Статус — в /myorders.`);
      await replyOrRefresh(ctx, source, `Заказ #${result.orderId} открыт, виты заказчика заморожены. Пришлите готовую работу через /myorders.`);
    } else {
      const price = await balanceOf(sql, acc.id);
      await notifyTg(applicant?.tg_id, `Ваша заявка #${ctx.match[1]} одобрена: заказ #${result.orderId} открыт. Пришлите готовую работу через /myorders.`);
      await replyOrRefresh(ctx, source, `Заявка одобрена, заказ #${result.orderId} открыт. Баланс: ${fmt(price)}`);
    }
  });

  bot.callbackQuery(/^market_reject:(\d+)(?:@(.+))?$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    // F-022: отклонение заявки — пользовательская операция рынка.
    if (!(await isModuleOn(flags, "market"))) return ctx.answerCallbackQuery(MARKET_OFF_TEXT);
    const appId = Number(ctx.match[1]);
    const rows = await sql.all("SELECT id FROM market_applications WHERE id = ? AND status = 'pending'", appId);
    if (!rows.length) return ctx.answerCallbackQuery("Заявка уже рассмотрена или не найдена");
    await wizPut(ctx.from.id, { kind: "market_reject", step: 0, data: { applicationId: String(appId), source: ctx.match[2] ?? "" } });
    await ctx.answerCallbackQuery();
    await ctx.reply(`Напишите причину отклонения заявки #${appId} одним сообщением, или отправьте «-», если не хотите её указывать. Участник получит уведомление.`);
  });

  bot.callbackQuery(/^market_resolve:(\d+):(buyer|seller)(?:@(.+))?$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    const source = parseSource(ctx.match[3]);
    const result = await resolveMarketDispute(sql, { orderId: Number(ctx.match[1]), moderatorId: acc.id, winner: ctx.match[2] as "buyer" | "seller", ts: nowSec() });
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const parties = (await sql.all<{ buyer_tg: number | null; seller_tg: number | null }>(
      "SELECT b.tg_id AS buyer_tg, s.tg_id AS seller_tg FROM market_orders o JOIN accounts b ON b.id=o.buyer_id JOIN accounts s ON s.id=o.seller_id WHERE o.id=?",
      Number(ctx.match[1]),
    ))[0];
    const winnerIsSeller = ctx.match[2] === "seller";
    await notifyTg(winnerIsSeller ? parties?.seller_tg : parties?.buyer_tg, `Спор по заказу #${ctx.match[1]} решён в вашу пользу: ${fmt(result.amount)} перечислено на ваш счёт.`);
    await notifyTg(winnerIsSeller ? parties?.buyer_tg : parties?.seller_tg, `Спор по заказу #${ctx.match[1]} решён не в вашу пользу. Подробности — у администрации.`);
    await replyOrRefresh(ctx, source, "Спор разрешён");
  });

  bot.command("market_new", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    // F-022: создание лота при выключенном рынке не запускаем.
    if (!(await isModuleOn(flags, "market"))) return ctx.reply(MARKET_OFF_TEXT);
    // Псевдоним прежней команды: ведёт в то же меню рынка, что и /market.
    await ctx.reply(MARKET_MENU_TEXT, { reply_markup: marketMenuKb() });
  });

  /** Выбор типа объявления на рынке: задание (ищу исполнителя) или услуга (ищу заказчика). */
  bot.callbackQuery(/^mn_kind:(want|offer)$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    // F-022: рубильник рынка останавливает создание.
    if (!(await isModuleOn(flags, "market"))) return ctx.answerCallbackQuery(MARKET_OFF_TEXT);
    const kind = ctx.match[1]!;
    await wizPut(ctx.from.id, { kind: "market_new", step: 0, data: { lotKind: kind } });
    await ctx.answerCallbackQuery();
    await ctx.reply(
      kind === "offer"
        ? "Разместим услугу: вы — исполнитель, заказчик найдётся на рынке. Шаг 1 из 4: напишите название — коротко, что вы предлагаете."
        : "Разместим задание: вы — заказчик, исполнитель откликнется. Шаг 1 из 4: напишите название — коротко, что нужно сделать.",
    );
  });

  // --- поиск и профили ---

  async function profileCard(ctx: Context, viewerId: number, target: AccountRow): Promise<void> {
    const p = await getProfile(sql, target.id);
    const kb = new InlineKeyboard();
    const canRate = viewerId !== target.id;
    if (canRate) {
      for (let s = 1; s <= 5; s++) kb.text(String(s), `school_rate:${target.id}:${s}`);
      kb.row();
    }
    const hint = canRate ? "\n\nПоставьте школьную оценку (1 — плохо, 5 — отлично):" : "";
    await ctx.reply(`${profileText(p)}${hint}`, { parse_mode: "HTML", ...(kb.inline_keyboard.length ? { reply_markup: kb } : {}) });
  }

  async function showSearch(ctx: Context, viewer: AccountRow, query: string): Promise<void> {
    const found = await searchByLogin(sql, query, 5);
    if (!found.length) {
      // Запрос из одних спецсимволов — не «участник не найден», а «поиск не дал результатов».
      const prefix = query.trim().toUpperCase().replace(/[%_]/g, "");
      if (!prefix) return void (await ctx.reply("Поиск не дал результатов. Логин — 6 символов из латиницы и цифр, как в /me у получателя."));
      return void (await ctx.reply(`Участник с логином «${query.trim().toUpperCase()}» не найден. Логин — 6 символов, как в /me у получателя.`));
    }
    if (found.length === 1) return profileCard(ctx, viewer.id, found[0]!);
    const kb = new InlineKeyboard();
    for (const a of found) kb.text(a.nick ? `${a.login} · ${a.nick}` : String(a.login), `search_pick:${a.id}`).row();
    await ctx.reply("Нашлось несколько участников с похожими логинами. Выберите нужного:", { reply_markup: kb });
  }

  bot.command("search", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    const q = (ctx.match?.toString() ?? "").trim();
    if (!q) {
      await wizPut(ctx.from!.id, { kind: "search", step: 0, data: {} });
      return ctx.reply("Напишите логин участника — 6 символов, например AB12CD. Можно ввести только начало: покажу всех подходящих.");
    }
    await showSearch(ctx, acc, q);
  });

  bot.callbackQuery(/^search_pick:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const target = await findById(sql, Number(ctx.match[1]));
    if (!target || target.deleted_at !== null) return ctx.answerCallbackQuery("Участник не найден");
    await ctx.answerCallbackQuery();
    await profileCard(ctx, acc.id, target);
  });

  bot.callbackQuery(/^school_rate:(\d+):([1-5])$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const targetId = Number(ctx.match[1]);
    const score = Number(ctx.match[2]);
    const result = await rateSchool(sql, { raterId: acc.id, targetId, score, comment: null, ts: nowSec() });
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const target = await findById(sql, targetId);
    await ctx.answerCallbackQuery("Оценка сохранена");
    await ctx.reply(`Вы поставили оценку ${score} участнику ${target?.login ?? "—"}. Менять оценку можно раз в неделю.`);
  });

  bot.command("profile", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    const login = (ctx.match?.toString() ?? "").trim();
    const target = login ? await findByLogin(sql, login) : acc;
    if (!target || target.deleted_at !== null) return ctx.reply("Участник не найден. Проверьте логин или найдите участника через /search.");
    await profileCard(ctx, acc.id, target);
  });

  const ADMIN_MENU_TEXT = [
    "<b>Административные очереди</b>",
    "• Жалобы — обращения участников к администрации.",
    "• Отклики на задания — школьники прислали выполнение школьного задания; проверить и одобрить или отклонить.",
    "• Начисления наград — одобренные отклики, по которым владелец проводит выплату.",
    "• Задания рынка на модерации — школьники предлагают свои задания; опубликовать или отклонить.",
    "• Опубликованные задания рынка — всё, что уже висит на рынке; можно прочитать, снять или написать автору.",
    "• Споры по заказам — заказчик и исполнитель не сошлись; решить, кому достанутся виты.",
  ].join("\n");

  function adminMenuKb(): InlineKeyboard {
    return new InlineKeyboard()
      .text("Жалобы", "admin_queue:reports").text("Отклики на задания", "admin_queue:task_submissions").row()
      .text("Начисления наград", "admin_queue:rewards").text("Задания рынка на модерации", "admin_queue:market_lots").row()
      .text("Опубликованные задания рынка", "admin_queue:market_published").text("Споры по заказам", "admin_queue:market_disputes");
  }

  /** Возврат к выбору очередей из любой админ-менюшки (пункт «Назад в /admin»). */
  bot.callbackQuery(/^admin_menu$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    await ctx.answerCallbackQuery();
    try {
      await ctx.editMessageText(ADMIN_MENU_TEXT, { parse_mode: "HTML", reply_markup: adminMenuKb() });
    } catch {
      await ctx.reply(ADMIN_MENU_TEXT, { parse_mode: "HTML", reply_markup: adminMenuKb() });
    }
  });

  bot.command("admin", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    try { assertModerator(acc); } catch (e) { return ctx.reply((e as Error).message); }
    await ctx.reply(ADMIN_MENU_TEXT, { parse_mode: "HTML", reply_markup: adminMenuKb() });
  });

  /** Админ-очереди: по 3 записи на страницу, листается кнопками, чтобы список не рос бесконечно. */
  const QUEUE_PAGE = 3;

  interface QueueItem {
    text: string;
    buttons: Array<{ label: string; data: string }>;
  }

  async function queueItems(kind: string): Promise<{ header: string; items: QueueItem[] }> {
    const header: Record<string, string> = {
      reports: "Жалобы участников. Нажмите на жалобу, чтобы открыть её.",
      task_submissions: "Отклики школьников на задания. Проверьте доказательство и одобрите или отклоните.",
      rewards: "Одобренные отклики: награду начисляет владелец кнопкой «Начислить».",
      market_lots: "Задания и услуги школьников, ожидающие публикации на рынке. Одобрите или отклоните.",
      market_published: "Опубликованные задания и услуги рынка. Нажмите, чтобы прочитать, снять с публикации или написать автору.",
      market_disputes: "Споры по заказам рынка: решите, кому достанутся зарезервированные виты — заказчику или исполнителю.",
    };
    const items: QueueItem[] = [];
    if (kind === "reports") {
      const rows = await listReports(sql, "new");
      const authors = await loginMap(rows.map((r) => r.account_id));
      for (const r of rows) items.push({ text: `Жалоба #${r.tag} (${r.number}) от ${authors.get(r.account_id) ?? "—"}: ${r.text ?? ""}`, buttons: [{ label: `#${r.tag} (${r.number})`, data: `report:${r.id}` }] });
    }
    if (kind === "task_submissions") {
      const rows = await pendingSubmissions(sql);
      const logins = await loginMap(rows.map((r) => r.account_id));
      for (const r of rows) {
        const proof = r.proof_file_id ? "фото" : r.comment ? `текст: ${r.comment.slice(0, 100)}` : "без доказательства";
        items.push({
          text: `Отклик #${r.id}: задание «${r.title}», участник ${logins.get(r.account_id) ?? `#${r.account_id}`}, доказательство: ${proof}`,
          buttons: [
            { label: `Одобрить #${r.id}`, data: `task:approve:${r.id}` },
            { label: `Отклонить #${r.id}`, data: `task:reject:${r.id}` },
          ],
        });
      }
    }
    if (kind === "rewards") {
      const rows = await pendingTaskRewards(sql);
      const logins = await loginMap(rows.map((r) => r.account_id));
      for (const r of rows) items.push({ text: `Награда за «${r.title}»: ${fmt(r.price)} участнику ${logins.get(r.account_id) ?? `#${r.account_id}`}`, buttons: [{ label: `Начислить #${r.submission_id}`, data: `task:grant:${r.submission_id}` }] });
    }
    if (kind === "market_lots") {
      const rows = await sql.all<{ id: number; title: string; description: string | null; price: number; login: string | null; lot_kind: string }>(
        "SELECT l.id, l.title, l.description, l.price, l.kind AS lot_kind, a.login FROM market_lots l JOIN accounts a ON a.id = l.author_id WHERE l.moderation_status = 'pending' ORDER BY l.id LIMIT 100",
      );
      for (const r of rows) items.push({
        text: `${r.lot_kind === "offer" ? "Услуга" : "Задание"} #${r.id} «${r.title}», ${fmt(r.price)}, автор ${r.login ?? "—"}\n${r.description ?? ""}`,
        buttons: [
          { label: `Опубликовать #${r.id}`, data: `market_mod:${r.id}:yes` },
          { label: `Отклонить #${r.id}`, data: `market_mod:${r.id}:no` },
        ],
      });
    }
    if (kind === "market_published") {
      const rows = await sql.all<{ id: number; title: string; price: number; login: string | null; lot_kind: string }>(
        "SELECT l.id, l.title, l.price, l.kind AS lot_kind, a.login FROM market_lots l JOIN accounts a ON a.id = l.author_id WHERE l.status = 'open' AND l.moderation_status = 'approved' ORDER BY l.id DESC LIMIT 100",
      );
      for (const r of rows) items.push({ text: `${r.lot_kind === "offer" ? "Услуга" : "Задание"} #${r.id} «${r.title}», ${fmt(r.price)}, автор ${r.login ?? "—"}`, buttons: [{ label: `Открыть #${r.id}`, data: `lot_view:${r.id}` }] });
    }
    if (kind === "market_disputes") {
      const rows = await sql.all<{ id: number; title: string; reason: string | null; amount: number; buyer_login: string | null; seller_login: string | null }>(
        `SELECT o.id, l.title, o.dispute_reason reason, o.amount, b.login AS buyer_login, s.login AS seller_login
         FROM market_orders o JOIN market_lots l ON l.id = o.lot_id
         JOIN accounts b ON b.id = o.buyer_id JOIN accounts s ON s.id = o.seller_id
         WHERE o.status = 'disputed' ORDER BY o.id LIMIT 100`,
      );
      for (const r of rows) items.push({
        text: `Спор по заказу #${r.id} «${r.title}»: сумма ${fmt(r.amount)}, заказчик ${r.buyer_login ?? "—"}, исполнитель ${r.seller_login ?? "—"}. Причина: ${r.reason ?? "не указана"}`,
        buttons: [
          { label: `Виты заказчику #${r.id}`, data: `market_resolve:${r.id}:buyer` },
          { label: `Виты исполнителю #${r.id}`, data: `market_resolve:${r.id}:seller` },
        ],
      });
    }
    return { header: header[kind ?? ""] ?? "", items };
  }

  async function queueView(kind: string, page: number): Promise<{ text: string; kb: InlineKeyboard }> {
    const { header, items } = await queueItems(kind);
    const maxPage = Math.max(0, Math.ceil(items.length / QUEUE_PAGE) - 1);
    const p = Math.min(Math.max(0, page), maxPage);
    const slice = items.slice(p * QUEUE_PAGE, p * QUEUE_PAGE + QUEUE_PAGE);
    const kb = new InlineKeyboard();
    // Действия несут источник (очередь и страницу), чтобы после выполнения
    // обновить то же сообщение, а не оставлять устаревший список на экране.
    const withSource = (data: string) => (/^(task:approve|task:reject|task:grant|market_mod|market_resolve)/.test(data) ? `${data}@q:${kind}:${p}` : data);
    for (const item of slice) {
      for (const b of item.buttons) kb.text(b.label, withSource(b.data));
      kb.row();
    }
    // Листание — стрелками: «Назад» оставлена за возвратом к выбору очередей.
    if (p > 0) kb.text("◀", `admin_queue:${kind}:${p - 1}`);
    if (items.length > (p + 1) * QUEUE_PAGE) kb.text("▶", `admin_queue:${kind}:${p + 1}`);
    if (p > 0 || items.length > (p + 1) * QUEUE_PAGE) kb.row();
    kb.text("Обновить", `admin_queue:${kind}:${p}`).row();
    kb.text("Назад", "admin_menu");
    const body = slice.length ? slice.map((i) => i.text).join("\n") : emptyQueueText(kind);
    const pageInfo = items.length > QUEUE_PAGE ? `\n\nСтраница ${p + 1} из ${Math.ceil(items.length / QUEUE_PAGE)}.` : "";
    return { text: `${header}\n\n${body}${pageInfo}`, kb };
  }

  function emptyQueueText(kind: string): string {
    const map: Record<string, string> = {
      reports: "Новых жалоб нет.",
      task_submissions: "Откликов на рассмотрении нет.",
      rewards: "Начислений в очереди нет.",
      market_lots: "На модерации ничего нет.",
      market_published: "Опубликованных заданий нет.",
      market_disputes: "Споров нет.",
    };
    return map[kind] ?? "Очередь пуста.";
  }

  /** Источник кнопки: очередь админа или экран /myorders. После действия обновляем его на месте. */
  type SourceRef = { kind: "queue"; queue: string; page: number } | { kind: "orders"; pages: MoPages } | null;

  function parseSource(raw: string | undefined): SourceRef {
    if (!raw) return null;
    const q = raw.match(/^q:([a-z_]+):(\d+)$/);
    if (q) return { kind: "queue", queue: q[1]!, page: Number(q[2]) };
    const m = raw.match(/^mo:(\d+):(\d+):(\d+):(\d+)$/);
    if (m) return { kind: "orders", pages: moPages(raw.slice(3)) };
    return null;
  }

  /** Обновить сообщение-источник свежим состоянием очереди или /myorders. Ошибки правки не роняют действие. */
  async function refreshSource(ctx: Context, source: SourceRef): Promise<void> {
    if (!source) return;
    try {
      if (source.kind === "queue") {
        const { text, kb } = await queueView(source.queue, source.page);
        await ctx.editMessageText(text, { reply_markup: kb });
      } else {
        if (!ctx.from) return;
        const acc = await findByTgId(sql, ctx.from.id);
        if (!acc) return;
        const { text, kb } = await myOrdersView(acc, source.pages);
        await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
      }
    } catch (error) {
      // «message is not modified» и устаревшие сообщения не важны: действие уже выполнено.
      console.error("refresh source failed:", String(error).slice(0, 120));
    }
  }

  /** Ответ на действие: правим сообщение-источник, а если кнопки пришли не из списка — шлём новое. */
  async function replyOrRefresh(ctx: Context, source: SourceRef, text: string): Promise<void> {
    if (source) {
      await refreshSource(ctx, source);
      // Из callback-контекста подтверждаем всплывашкой, из мастера (сообщение) — текстом.
      if (ctx.callbackQuery) await ctx.answerCallbackQuery(text);
      else await ctx.reply(text);
      return;
    }
    if (ctx.callbackQuery) await ctx.answerCallbackQuery();
    await ctx.reply(text);
  }

  bot.callbackQuery(/^admin_queue:(reports|task_submissions|market_lots|market_published|market_disputes|rewards)(?::(\d+))?$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    const kind = ctx.match[1]!;
    const page = Number(ctx.match[2] ?? 0);
    const { text, kb } = await queueView(kind, page);
    await ctx.answerCallbackQuery("Обновлено");
    try {
      await ctx.editMessageText(text, { reply_markup: kb });
    } catch {
      await ctx.reply(text, { reply_markup: kb });
    }
  });

  /** Карточка объявления рынка для модератора: прочитать, снять, написать автору. */
  bot.callbackQuery(/^lot_view:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    const lotId = Number(ctx.match[1]);
    const lot = (await sql.all<{ id: number; title: string; description: string | null; price: number; status: string; moderation_status: string; author_login: string | null; author_id: number; lot_kind: string }>(
      "SELECT l.id, l.title, l.description, l.price, l.status, l.moderation_status, l.kind AS lot_kind, a.login AS author_login, l.author_id FROM market_lots l JOIN accounts a ON a.id = l.author_id WHERE l.id = ?", lotId,
    ))[0];
    if (!lot) return ctx.answerCallbackQuery("Объявление не найдено");
    const kb = new InlineKeyboard();
    const state = lot.moderation_status === "pending"
      ? "ожидает модерации"
      : lot.moderation_status === "rejected"
        ? "отклонено модерацией"
        : lot.status === "open"
          ? "опубликовано"
          : "закрыто";
    if (lot.moderation_status === "pending") kb.text("Опубликовать", `market_mod:${lotId}:yes`).text("Отклонить", `market_mod:${lotId}:no`).row();
    if (lot.status === "open" && lot.moderation_status === "approved") kb.text("Снять с публикации", `lot_close:${lotId}`).row();
    kb.text("Написать автору", `lot_message:${lotId}`).row();
    kb.text("Назад", "admin_menu");
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `${lot.lot_kind === "offer" ? "Услуга" : "Задание"} #${lot.id} (${state})\nНазвание: ${lot.title}\nОписание: ${lot.description ?? "—"}\nЦена: ${fmt(lot.price)}\nАвтор: ${lot.author_login ?? "—"}`,
      { reply_markup: kb },
    );
  });

  bot.callbackQuery(/^lot_close:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    const lotId = Number(ctx.match[1]);
    const result = await closeMarketLot(sql, { lotId, moderatorId: acc.id, ts: nowSec() });
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const lot = (await sql.all<{ tg_id: number | null; title: string }>("SELECT a.tg_id, l.title FROM market_lots l JOIN accounts a ON a.id = l.author_id WHERE l.id = ?", lotId))[0];
    await notifyTg(lot?.tg_id, `Ваше задание «${lot?.title ?? ""}» снято с публикации администрацией.`);
    await ctx.answerCallbackQuery("Объявление снято с публикации");
  });

  bot.callbackQuery(/^lot_message:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    // F-022: рубильник рынка — переписка по объявлениям тоже остановлена.
    if (!(await isModuleOn(flags, "market"))) return ctx.answerCallbackQuery(MARKET_OFF_TEXT);
    await wizPut(ctx.from.id, { kind: "lot_message", step: 0, data: { lotId: ctx.match[1]! } });
    await ctx.answerCallbackQuery();
    await ctx.reply("Напишите сообщение автору задания одним сообщением. Он получит его от бота.");
  });

  bot.callbackQuery(/^market_mod:(\d+):(yes|no)(?:@(.+))?$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    const approve = ctx.match[2] === "yes";
    const source = parseSource(ctx.match[3]);
    const reason = approve ? null : "Не соответствует правилам рынка";
    const result = await moderateMarketLot(sql, { lotId: Number(ctx.match[1]), moderatorId: acc.id, approve, reason, ts: nowSec() });
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const lot = (await sql.all<{ tg_id: number | null; title: string }>("SELECT a.tg_id, l.title FROM market_lots l JOIN accounts a ON a.id = l.author_id WHERE l.id = ?", Number(ctx.match[1])))[0];
    if (approve) await notifyTg(lot?.tg_id, `Ваше задание «${lot?.title ?? ""}» одобрено и опубликовано на рынке (/market).`);
    else await notifyTg(lot?.tg_id, `Ваше задание «${lot?.title ?? ""}» отклонено модерацией. Причина: ${reason}.`);
    await replyOrRefresh(ctx, source, approve ? "Объявление опубликовано" : "Объявление отклонено");
  });

  bot.command("help", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    await ctx.reply(helpText(acc?.role ?? "user", deps.testMode), { parse_mode: "HTML" });
  });

  // S1-F05: удаление аккаунта — только с явным подтверждением кнопкой.
  bot.command("delme", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    await wizPut(from.id, { kind: "delme", step: 0, data: {} });
    const kb = new InlineKeyboard().text("Да, удалить аккаунт", "delme_yes").row().text("Отмена", "delme_no").row();
    await ctx.reply(
      "Удаление аккаунта необратимо: остаток витов сгорит, логин освободится, а сам аккаунт будет обезличен. Подтвердите действие кнопкой.",
      { reply_markup: kb },
    );
  });

  bot.callbackQuery(/^delme_yes$/, async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const st = await wizGet(from.id);
    // Подтверждение без активного мастера /delme не выполняется: защита от старых кнопок.
    if (!st || st.kind !== "delme") return ctx.answerCallbackQuery("Сначала отправьте /delme");
    await wizDrop(from.id);
    const acc = await findByTgId(sql, from.id);
    if (!acc) { await ctx.answerCallbackQuery(); return ctx.reply("Аккаунт уже удалён."); }
    const ts = nowSec();
    const burn = await systemAccountId(sql, "burn");
    const burned = await deleteAccount(sql, acc.id, burn, { burnOnDelete: settings.burnOnDelete }, ts);
    await audit(sql, ts, acc.id, "delete_account", acc.id, `burned=${burned}`);
    await ctx.answerCallbackQuery();
    await ctx.reply(`Аккаунт удалён. Остаток ${fmt(burned)} сгорел. История операций системы сохранена обезличенно.`);
  });

  bot.callbackQuery(/^delme_no$/, async (ctx) => {
    await wizDrop(ctx.from.id);
    await ctx.answerCallbackQuery("Отменено");
    await ctx.reply("Удаление аккаунта отменено.");
  });

  // --- административные ---

  bot.command("repair", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc || !canRepair(acc)) return ctx.reply("Недостаточно прав: аварийный режим доступен владельцу и дежурному.");
    const arg = (ctx.match?.toString() ?? "").trim().toLowerCase();
    const on = arg === "on";
    const off = arg === "off";
    if (!on && !off) return ctx.reply("Формат: /repair on — остановить все модули, /repair off — запустить снова.");
    await setFlag(flags, "readonly", on, settings.repairTimeoutMinutes);
    await audit(sql, nowSec(), acc.id, on ? "repair_on" : "repair_off", null, null);
    await ctx.reply(on ? `Аварийный режим включён: бот не принимает операции. Включится сам через ${settings.repairTimeoutMinutes} минут.` : "Аварийный режим выключен: бот снова принимает операции.");
  });

  bot.command("flags", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc || acc.role !== "owner") return ctx.reply("Недостаточно прав: это команда владельца.");
    const f = await allFlags(flags);
    const lines = Object.entries(f).map(([k, v]) => `${k}: ${v ? "выключен" : "работает"}`);
    await ctx.reply(["Состояние модулей (выключен — операции модуля не проходят):", ...lines].join("\n"));
  });

  bot.command("flag", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc || acc.role !== "owner") return ctx.reply("Недостаточно прав: это команда владельца.");
    const parts = (ctx.match?.toString() ?? "").trim().split(/\s+/);
    const name = parts[0] ?? "";
    const action = parts[1];
    if (!MODULES.includes(name as never) || (action !== "on" && action !== "off")) {
      return ctx.reply(`Формат: /flag МОДУЛЬ on|off, где off — остановить модуль, on — запустить. Модули: ${MODULES.join(", ")}.`);
    }
    const stop = action === "off";
    await setFlag(flags, name as never, stop, settings.repairTimeoutMinutes);
    await audit(sql, nowSec(), acc.id, "flag_change", null, `${name}=${stop ? "off" : "on"}`);
    await ctx.reply(`Модуль ${name} ${stop ? `выключен (сам включится через ${settings.repairTimeoutMinutes} минут)` : "включён"}.`);
  });

  bot.command("grant", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try {
      assertOwner(acc);
    } catch (e) {
      return ctx.reply((e as Error).message);
    }
    const parts = (ctx.match?.toString() ?? "").trim().split(/\s+/);
    const target = await findByLogin(sql, parts[0] ?? "");
    const amount = Number(parts[1]);
    const reason = parts.slice(2).join(" ");
    if (!target || !Number.isInteger(amount) || amount <= 0 || !reason) return ctx.reply("Формат: /grant ЛОГИН СУММА ПРИЧИНА — начислить виты участнику.");
    // S1-F09: энтропия в op_id — два /grant в одну секунду не должны упираться в UNIQUE.
    const ts = nowSec();
    const r = await accrue(sql, caps(settings), { toId: target.id, amount, kind: "accrual", reason, ref: null, actorId: acc.id, opId: `grant:${acc.id}:${target.id}:${amount}:${ts}:${Math.floor(deps.rand() * 1e9)}` }, ts);
    await ctx.reply(r.ok ? `Начислено ${fmt(amount)} участнику ${target.login}.` : `Отказ: ${r.reason}`);
  });

  bot.command("correct", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try {
      assertOwner(acc);
    } catch (e) {
      return ctx.reply((e as Error).message);
    }
    const parts = (ctx.match?.toString() ?? "").trim().split(/\s+/);
    const target = await findByLogin(sql, parts[0] ?? "");
    const amount = Number(parts[1]);
    const reason = parts.slice(2).join(" ");
    if (!target || !Number.isInteger(amount) || amount === 0 || !reason) return ctx.reply("Формат: /correct ЛОГИН СУММА ПРИЧИНА. Сумма со знаком «+» — начислить, «−» — списать.");
    // S5-F17: энтропия в op_id — два /correct в одну секунду не должны упираться в UNIQUE.
    const ts = nowSec();
    const r = await correct(sql, caps(settings), { accountId: target.id, amount, reason, actorId: acc.id, opId: `corr:${acc.id}:${target.id}:${amount}:${ts}:${Math.floor(deps.rand() * 1e9)}` }, ts);
    await ctx.reply(r.ok ? "Корректировка применена." : `Отказ: ${r.reason}`);
  });

  // F-011: настройки владельца через чат — whitelist и валидация в setSetting.
  bot.command("set", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try {
      assertOwner(acc);
    } catch (e) {
      return ctx.reply((e as Error).message);
    }
    const raw = (ctx.match?.toString() ?? "").trim();
    if (!raw) {
      // Список доступных ключей с текущими значениями.
      const lines = listSettableKeys().map((k) => `${k}: ${JSON.stringify((settings as unknown as Record<string, unknown>)[k])}`);
      return ctx.reply(["Доступные настройки (текущие значения):", ...lines, "", "Формат: /set ключ значение"].join("\n"));
    }
    const parts = raw.split(/\s+/);
    const key = parts[0] ?? "";
    const value = parts.slice(1).join(" ");
    if (!value) return ctx.reply("Формат: /set ключ значение. Список ключей — /set без аргументов.");
    const ts = nowSec();
    try {
      await setSetting(sql, key, value, acc.id, ts);
    } catch (e) {
      if (e instanceof DomainError) return ctx.reply(e.message);
      throw e;
    }
    // setSetting не пишет audit — фиксируем смену настройки здесь.
    await audit(sql, ts, acc.id, "setting_change", null, `${key}=${value}`);
    // Рантайм-копия настроек обновляется, чтобы новое значение действовало
    // без перезапуска воркера (объект deps.settings общий на процесс):
    // перечитываем сохранённое значение из БД, не дублируя парсинг setSetting.
    const saved = await sql.all<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
    if (saved[0]) {
      try {
        (settings as unknown as Record<string, unknown>)[key] = JSON.parse(saved[0].value);
      } catch {
        // битое значение не должно ронять обработчик: в БД оно прошло валидацию setSetting
      }
    }
    await ctx.reply(`Настройка ${key} обновлена.`);
  });

  // F-013: последние записи журнала аудита — раньше читать audit_log из чата было нельзя.
  bot.command("audit", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try {
      assertOwner(acc);
    } catch (e) {
      return ctx.reply((e as Error).message);
    }
    const rows = await sql.all<{ ts: number; actor_id: number | null; action: string; target_id: number | null; detail: string | null }>(
      "SELECT ts, actor_id, action, target_id, detail FROM audit_log ORDER BY id DESC LIMIT 20",
    );
    if (!rows.length) return ctx.reply("Журнал аудита пуст.");
    const lines = rows.map((r) => {
      const detail = r.detail ? escHtml(r.detail.length > 80 ? `${r.detail.slice(0, 80)}...` : r.detail) : "";
      const target = r.target_id != null ? ` #${r.target_id}` : "";
      return `${fmtTs(r.ts)} ${escHtml(r.action)}${target} ${detail}`.trimEnd();
    });
    await ctx.reply(["Последние записи аудита:", ...lines].join("\n"), { parse_mode: "HTML" });
  });

  bot.command("testgrant", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!canUseTestGrant(acc, deps.testMode)) return ctx.reply("Команда доступна только владельцу тестового бота.");
    const amount = Number((ctx.match?.toString() ?? "").trim());
    if (!Number.isInteger(amount) || amount <= 0) return ctx.reply("Формат: /testgrant СУММА — начислить себе виты для проверки.");
    const ts = nowSec();
    // S1-F09: та же энтропия, что в /grant — повтор в одну секунду не должен падать в UNIQUE.
    await testGrant(sql, { toId: acc!.id, amount, actorId: acc!.id, opId: `testgrant:${acc!.id}:${amount}:${ts}:${Math.floor(deps.rand() * 1e9)}` }, ts);
    await ctx.reply(`Тестово начислено ${fmt(amount)}. Баланс: ${fmt(await balanceOf(sql, acc!.id))}`);
  });

  bot.command("code", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try { assertModerator(acc); } catch (e) { return ctx.reply((e as Error).message); }
    // Имя бота для deep-link: botInfo доступен после init(), который webhook-обработка
    // вызывает до хендлера. Защита на случай вызова до init (тесты без botInfo).
    let botUsername = "ViTuCoin_bot";
    try { botUsername = bot.botInfo?.username ?? botUsername; } catch { /* botInfo ещё не готов */ }
    const parts = (ctx.match?.toString() ?? "").trim().split(/\s+/);
    if (parts[0] === "del") {
      const target = (parts[1] ?? "").trim().toUpperCase();
      if (!target) return ctx.reply("Формат: /code del КОД — деактивировать код. Неиспользованные активации сгорают, выданные виты остаются у участников.");
      const rows = await listCodes(sql, acc.role === "owner" ? null : acc.id);
      const row = rows.find((c) => c.code === target);
      if (!row) return ctx.reply("Код не найден среди ваших. Список ваших кодов — /code без аргументов.");
      const r = await deleteCode(sql, { codeId: row.id, actorId: acc.id }, nowSec());
      if (!r.ok) return ctx.reply(r.reason);
      return ctx.reply(`Код ${row.code} удалён: активировать его больше нельзя.${r.burned > 0 ? ` Неиспользованные активации сожжены: ${fmt(r.burned)}.` : ""} Уже выданные по нему виты остались у участников.`);
    }
    if (parts[0] !== "new") {
      const rows = await listCodes(sql, acc.id);
      return ctx.reply(rows.map((c) => `${c.code} · ${c.kind === "qr" ? "QR" : "промокод"} · ${fmt(c.value)} · активаций ${c.used_count}/${c.max_activations}${c.active ? "" : " · удалён"}`).join("\n") || "Ваших кодов нет. Создать: /code new, удалить: /code del КОД.");
    }
    const kind = parts[1] as "qr" | "promo";
    const value = Number(parts[2]);
    const maxAct = Number(parts[3]);
    const hours = Number(parts[4]);
    const label = parts.slice(5).join(" ") || null;
    if (kind !== "qr" && kind !== "promo") {
      return ctx.reply(`Тип кода должен быть «qr» или «promo», а не «${kind}». Формат: /code new qr|promo СУММА АКТИВАЦИЙ ЧАСЫ [ПОДПИСЬ].`);
    }
    if (!Number.isInteger(value) || value <= 0) {
      return ctx.reply(`Сумма кода должна быть целым положительным числом витов, а не «${parts[2] ?? ""}».`);
    }
    if (!Number.isInteger(maxAct) || maxAct <= 0) {
      return ctx.reply(`Число активаций должно быть целым положительным, а не «${parts[3] ?? ""}».`);
    }
    if (!Number.isFinite(hours) || hours <= 0) {
      return ctx.reply(`Срок действия должен быть положительным числом часов, а не «${parts[4] ?? ""}».`);
    }
    const row = await createCode(sql, deps.rand, { kind, value, maxActivations: maxAct, hours, label, createdBy: acc.id }, nowSec());
    const link = `https://t.me/${botUsername}?start=${row.code}`;
    // copyText копирует в буфер обмена на клиенте, без callback на сервер.
    const copyKb = new InlineKeyboard().copyText("Скопировать код", { text: row.code });
    if (kind === "qr") {
      // imageSync возвращает Buffer (PNG) — валидно для sendPhoto в Workers.
      const png = qr.imageSync(link, { type: "png", size: 6, margin: 1 });
      await ctx.replyWithPhoto(new InputFile(png, `qr-${row.code}.png`), {
        caption: `QR-код создан: ${row.code}\nСсылка: ${link}\nСумма: ${fmt(row.value)}, активаций: ${row.max_activations}, действует ${hours} ч.\nУчастник сканирует QR или переходит по ссылке и получает виты.`,
        reply_markup: copyKb,
      });
    } else {
      await ctx.reply(
        `Промокод создан: ${row.code}\nСумма: ${fmt(row.value)}, активаций: ${row.max_activations}, действует ${hours} ч.\nУчастник вводит: /promo ${row.code}`,
        { reply_markup: copyKb },
      );
    }
  });

  /** Список кодов администрации: по CODES_PAGE на страницу, с датами создания и истечения. */
  const CODES_PAGE = 8;

  async function codesView(page: number): Promise<{ text: string; kb: InlineKeyboard }> {
    const rows = await listCodes(sql, null);
    const now = nowSec();
    const pages = Math.max(1, Math.ceil(rows.length / CODES_PAGE));
    const p = Math.min(Math.max(0, page), pages - 1);
    const slice = rows.slice(p * CODES_PAGE, p * CODES_PAGE + CODES_PAGE);
    const kb = new InlineKeyboard();
    if (!rows.length) return { text: "Кодов нет.", kb };
    const lines: string[] = [];
    if (pages > 1) lines.push(`Страница ${p + 1} из ${pages}.`);
    for (const c of slice) {
      const acts = await codeActivations(sql, c.id);
      const expired = c.active === 1 && c.expires_at <= now;
      lines.push(`${c.code} · ${c.kind === "qr" ? "QR" : "промокод"} · ${fmt(c.value)} · активаций ${c.used_count}/${c.max_activations} · всего активаций: ${acts.length} · создан ${fmtTs(c.created_at)} · действует до ${fmtTs(c.expires_at)}${expired ? " — ИСТЁК" : ""}${c.active ? "" : " · удалён"}`);
    }
    lines.push("", "Удалить код: /code del КОД (неиспользованные активации сгорают).");
    if (pages > 1) {
      if (p > 0) kb.text("◀", `codes_page:${p - 1}`);
      kb.text(`${p + 1}/${pages}`, `codes_page:${p}`);
      if (p + 1 < pages) kb.text("▶", `codes_page:${p + 1}`);
      kb.row();
      kb.text("Обновить", `codes_page:${p}`);
    }
    return { text: lines.join("\n"), kb };
  }

  bot.command("codes", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc || (acc.role !== "admin" && acc.role !== "owner")) return ctx.reply("Недостаточно прав: это команда администрации.");
    const { text, kb } = await codesView(0);
    await ctx.reply(text, kb.inline_keyboard.length ? { reply_markup: kb } : undefined);
  });

  bot.callbackQuery(/^codes_page:(\d+)$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc || (acc.role !== "admin" && acc.role !== "owner")) return ctx.answerCallbackQuery("Недостаточно прав");
    const { text, kb } = await codesView(Number(ctx.match![1]));
    await ctx.answerCallbackQuery("Обновлено");
    await ctx.editMessageText(text, kb.inline_keyboard.length ? { reply_markup: kb } : undefined);
  });

  bot.command("task", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try {
      assertModerator(acc);
    } catch (e) {
      return ctx.reply((e as Error).message);
    }
    const parts = (ctx.match?.toString() ?? "").trim().split(/\s+/);
    if (parts[0] !== "new") {
      // Компактное меню вместо простыни: очереди листаются постранично (как «Начисления наград» в /admin).
      const kb = new InlineKeyboard()
        .text("Создать задание", "task_new_btn").row()
        .text("Отклики на задания", "admin_queue:task_submissions").row()
        .text("Начисления наград", "admin_queue:rewards");
      return ctx.reply(
        "/task — команда администрации: создать школьное задание (/task new) и разобрать отклики участников. Список заданий для выполнения — /tasks.",
        { reply_markup: kb },
      );
    }
    await wizPut(ctx.from!.id, { kind: "task", step: 0, data: {} });
    return ctx.reply("Создадим школьное задание — его увидят участники в /tasks. Шаг 1: напишите название — коротко, что нужно сделать.");
  });

  /** Кнопка «Создать задание» в меню /task — тот же мастер, что и /task new. */
  bot.callbackQuery(/^task_new_btn$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    await wizPut(ctx.from.id, { kind: "task", step: 0, data: {} });
    await ctx.answerCallbackQuery();
    await ctx.reply("Создадим школьное задание — его увидят участники в /tasks. Шаг 1: напишите название — коротко, что нужно сделать.");
  });

  bot.callbackQuery(/^task:approve:(\d+)(?:@(.+))?$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc || (acc.role !== "admin" && acc.role !== "owner")) return ctx.answerCallbackQuery("Недостаточно прав");
    const submissionId = Number(ctx.match[1]);
    const source = parseSource(ctx.match[2]);
    const result = await reviewSubmission(sql, caps(settings), { submissionId, approve: true, rejectReason: null, reviewerId: acc.id, opId: `review:${submissionId}:${acc.id}` }, nowSec());
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const rows = await sql.all<{ tg_id: number | null; title: string; price: number }>("SELECT a.tg_id, t.title, t.price FROM task_submissions s JOIN accounts a ON a.id = s.account_id JOIN tasks t ON t.id = s.task_id WHERE s.id = ?", submissionId);
    const message = `Отклик #${submissionId} одобрен. Награду ${fmt(rows[0]!.price)} начисляет владелец кнопкой «Начислить» в /queue.`;
    const owners = await sql.all<{ tg_id: number }>("SELECT tg_id FROM accounts WHERE role = 'owner' AND deleted_at IS NULL AND tg_id IS NOT NULL");
    for (const owner of owners) await bot.api.sendMessage(owner.tg_id, message);
    await notifyTg(rows[0]?.tg_id, `Ваш отклик на задание «${rows[0]?.title ?? ""}» одобрен. Награда ${fmt(rows[0]?.price ?? 0)} поступит, как только владелец проведёт начисление.`);
    await replyOrRefresh(ctx, source, `Отклик #${submissionId} одобрен`);
  });

  bot.callbackQuery(/^task:reject:(\d+)(?:@(.+))?$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc || (acc.role !== "admin" && acc.role !== "owner")) return ctx.answerCallbackQuery("Недостаточно прав");
    const submissionId = Number(ctx.match[1]);
    const rows = await sql.all("SELECT id FROM task_submissions WHERE id = ? AND status = 'pending'", submissionId);
    if (!rows.length) return ctx.answerCallbackQuery("Отклик уже разобран или не найден");
    await wizPut(ctx.from.id, { kind: "task_review", step: 0, data: { submissionId: String(submissionId), source: ctx.match[2] ?? "" } });
    await ctx.answerCallbackQuery();
    await ctx.reply(`Напишите причину отклонения отклика #${submissionId} одним сообщением, или отправьте «-», если не хотите её указывать. Участник получит уведомление.`);
  });

  bot.callbackQuery(/^task:grant:(\d+)(?:@(.+))?$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc || acc.role !== "owner") return ctx.answerCallbackQuery("Начислять может только владелец");
    const submissionId = Number(ctx.match[1]);
    const source = parseSource(ctx.match[2]);
    // F-031: канонический op_id строится внутри домена, опция opId убрана из контракта.
    const result = await grantApprovedTaskReward(sql, caps(settings), { submissionId, ownerId: acc.id }, nowSec());
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const rows = await sql.all<{ tg_id: number | null; title: string }>("SELECT a.tg_id, t.title FROM task_submissions s JOIN accounts a ON a.id = s.account_id JOIN tasks t ON t.id = s.task_id WHERE s.id = ?", submissionId);
    await notifyTg(rows[0]?.tg_id, `За задание «${rows[0]?.title ?? ""}» начислено ${fmt(result.amount)}. Баланс: ${fmt(await balanceOf(sql, result.accountId))}`);
    await replyOrRefresh(ctx, source, `Начислено ${fmt(result.amount)} по отклику #${submissionId}`);
  });

  bot.command("queue", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try {
      assertModerator(acc);
    } catch (e) {
      return ctx.reply((e as Error).message);
    }
    // Очереди листаются постранично в /admin: команда открывает тот же выбор,
    // вместо простыни всех откликов и жалоб одним сообщением.
    await ctx.reply(ADMIN_MENU_TEXT, { parse_mode: "HTML", reply_markup: adminMenuKb() });
  });

  bot.command("role", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try {
      assertOwner(acc);
    } catch (e) {
      return ctx.reply((e as Error).message);
    }
    const parts = (ctx.match?.toString() ?? "").trim().split(/\s+/);
    const target = await findByLogin(sql, parts[0] ?? "");
    const role = parts[1];
    const duty = parts[2] === "duty" ? 1 : 0;
    if (!target || !["owner", "admin", "user"].includes(role ?? "")) return ctx.reply("Формат: /role ЛОГИН owner|admin|user [duty]. duty — право аварийного режима.");
    await setRole(sql, acc.id, target.id, role!, duty, nowSec());
    await ctx.reply(`Роль ${target.login}: ${roleLabel(role!)}${duty ? ", дежурный" : ""}.`);
  });

  bot.command("stats", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc || acc.role !== "owner") return ctx.reply("Недостаточно прав: это команда владельца.");
    // S4-F09: «Выпущено витов» читается из season_counter — той же величины, что
    // учитывает capSeason. Раньше SUM по ledger включал test_grant и legacy-записи.
    const emitted = (await sql.all<{ t: number }>("SELECT COALESCE(total,0) AS t FROM season_counter WHERE id=1"))[0]!.t;
    const burned = (await sql.all<{ t: number }>("SELECT COALESCE(SUM(amount),0) AS t FROM ledger WHERE kind = 'burn'"))[0]!.t;
    const users = (await sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM accounts WHERE kind = 'user' AND deleted_at IS NULL"))[0]!.n;
    const treasury = await balanceOf(sql, await systemAccountId(sql, "treasury"));
    await ctx.reply(`Участников: ${users}\nВыпущено витов: ${fmt(emitted)}\nСожжено: ${fmt(burned)}\nВ казне: ${fmt(treasury)}`);
  });

  // --- мастера (пошаговые) ---

  bot.callbackQuery(/^tw_proof:(none|optional|required)$/, async (ctx) => {
    const st = await wizGet(ctx.from.id);
    // Повторный клик после создания задания: маркер завершения вместо ошибки.
    if (st?.kind === "task_done") return ctx.answerCallbackQuery(`Задание #${st.data.taskId ?? ""} уже создано. Новое — /task new`);
    if (!st || st.kind !== "task" || st.step < 3) return ctx.answerCallbackQuery("Диалог создания задания не начат или уже завершён. Начните заново: /task new");
    st.data.proof = ctx.match[1]!;
    st.step = 4;
    await wizPut(ctx.from.id, st);
    await ctx.answerCallbackQuery();
    await ctx.reply("Последний шаг: сколько участников могут выполнить задание? Нажмите кнопку или напишите число.", { reply_markup: slotsKeyboard() });
  });

  bot.callbackQuery(/^tw_slots:(-|\d+)$/, async (ctx) => {
    const st = await wizGet(ctx.from.id);
    // Повторный клик после создания задания: Telegram мог доставить callback дважды
    // (или двойной тап). Первый клик создал задание; второй отвечает с номером,
    // а не ошибкой — задание уже опубликовано.
    if (st?.kind === "task_done") return ctx.answerCallbackQuery(`Задание #${st.data.taskId ?? ""} уже создано. Новое — /task new`);
    if (!st || st.kind !== "task" || st.step < 3) {
      return ctx.answerCallbackQuery("Задание уже создано. Новое — /task new");
    }
    if (!st.data.proof) {
      await ctx.answerCallbackQuery();
      return ctx.reply("Сначала выберите, как подтвердить выполнение:", { reply_markup: proofKeyboard() });
    }
    await ctx.answerCallbackQuery();
    await finishTaskCreationFor(ctx, st, ctx.match[1]!);
  });

  bot.callbackQuery(/^mn_proof:(0|1)$/, async (ctx) => {
    const st = await wizGet(ctx.from.id);
    // Повторный клик после отправки на модерацию: состояние уже сброшено.
    if (!st || st.kind !== "market_new" || st.step !== 3) return ctx.answerCallbackQuery("Задание уже отправлено на проверку. Новое — /market_new");
    // F-022: рубильник остановил рынок, пока шёл мастер — лот не создаём.
    if (!(await isModuleOn(flags, "market"))) return ctx.answerCallbackQuery(MARKET_OFF_TEXT);
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    await wizDrop(ctx.from.id);
    const lot = await createMarketLot(sql, { authorId: acc.id, title: st.data.title ?? "", description: st.data.description ?? "", price: Number(st.data.price), proofRequired: ctx.match[1] === "1", ts: nowSec(), kind: st.data.lotKind === "offer" ? "offer" : "want" });
    await notifyAdmins(
      `${st.data.lotKind === "offer" ? "Новая услуга" : "Новое задание"} на рынок — «${lot.title}» (#${lot.id})\nАвтор: ${acc.login}\nЦена: ${fmt(lot.price)}\nОписание: ${lot.description ?? "—"}`,
      new InlineKeyboard().text("Открыть модерацию", `lot_view:${lot.id}`),
    );
    await ctx.answerCallbackQuery();
    return ctx.reply(`Объявление #${lot.id} отправлено на проверку. После одобрения оно появится в /market, а заявки — в /myorders.`);
  });

  /** Финал мастера задания: категория уже выбрана по цене, создаём и сообщаем. */
  async function finishTaskCreationFor(ctx: Context, st: WizardState, slotsRaw: string): Promise<void> {
    const from = ctx.from!;
    const acc = await findByTgId(sql, from.id);
    if (!acc || (acc.role !== "owner" && acc.role !== "admin")) return void ctx.reply("Недостаточно прав: задания создаёт администрация.");
    const slots = slotsRaw === "-" ? null : Number(slotsRaw);
    if (slots !== null && (!Number.isInteger(slots) || slots <= 0)) {
      await wizDrop(from.id);
      return void ctx.reply("Число мест — целое положительное число, «-» или кнопка «Без ограничения».");
    }
    const price = Number(st.data.price);
    const category = categoryForPrice(price, settings);
    if (!category) {
      const { lo, hi } = priceBounds(settings);
      await wizPut(from.id, { kind: "task", step: 2, data: st.data });
      return void ctx.reply(`Цена должна быть целым числом от ${lo} до ${hi} витов. Напишите цену ещё раз.`);
    }
    try {
      const t = await createTask(sql, { small: settings.taskPriceSmall, medium: settings.taskPriceMedium, large: settings.taskPriceLarge }, {
        title: st.data.title!, description: st.data.description || null, price,
        category, proof: st.data.proof as never,
        slots, expiresAt: null, createdBy: acc.id,
      }, nowSec());
      // Маркер завершения: повторный callback (двойная доставка или двойной тап)
      // получит номер задания, а не «мастер потерян».
      await wizPut(from.id, { kind: "task_done", step: 0, data: { taskId: String(t.id) } });
      return void ctx.reply(`Задание #${t.id} создано: «${t.title}», награда ${fmt(t.price)}. Оно видно участникам в /tasks.`);
    } catch (e) {
      await wizDrop(from.id);
      return void ctx.reply(`Не удалось создать задание: ${(e as Error).message}`);
    }
  }

  bot.on("message:text", async (ctx, next) => {
    const from = ctx.from;
    if (!from) return next();
    const st = await wizGet(from.id);
    if (!st) return next();
    if (st.kind === "task_apply") {
      const acc = await findByTgId(sql, from.id); if (!acc) return;
      const comment = typeof ctx.message.text === "string" ? ctx.message.text.trim() : null;
      const taskId = Number(st.data.taskId);
      const result = await submitTask(sql, { taskId, accountId: acc.id, proofFileId: null, comment: comment === "-" ? null : comment }, nowSec());
      if (!result.ok) return ctx.reply(result.reason);
      await wizDrop(from.id);
      const task = (await sql.all<{ title: string }>("SELECT title FROM tasks WHERE id=?", taskId))[0]!;
      await ctx.reply(`Отклик отправлен на рассмотрение. Номер отклика: #${result.submissionId}. Решение придёт сюда сообщением, статус — в /myorders.`);
      const admins = await sql.all<{ tg_id: number }>("SELECT tg_id FROM accounts WHERE role IN ('owner','admin') AND deleted_at IS NULL AND tg_id IS NOT NULL");
      for (const admin of admins) await bot.api.sendMessage(admin.tg_id, `Новый отклик #${result.submissionId} на задание «${task.title}». Разобрать: /queue`);
      return;
    }
    if (!("text" in ctx.message) || typeof ctx.message.text !== "string") return next();
    const text = ctx.message.text.trim();

    if (st.kind === "me_name") {
      const acc = await findByTgId(sql, from.id);
      if (!acc) return;
      await wizDrop(from.id);
      const result = await setNick(sql, { accountId: acc.id, nick: text, actorId: acc.id, ts: nowSec() });
      if (!result.ok) return ctx.reply(result.reason);
      return ctx.reply(`Имя изменено на «${text}». Логин ${acc.login ?? "—"} остался прежним.`);
    }

    if (st.kind === "send") {
      if (st.step === 0) {
        await wizPut(from.id, { kind: "send", step: 1, data: { login: text } });
        return ctx.reply(`Сколько витов перевести участнику ${text.toUpperCase()}? Напишите целое число.`);
      }
      const acc = await findByTgId(sql, from.id);
      if (!acc) return;
      await wizDrop(from.id);
      await doTransfer(deps, ctx, acc, st.data.login!, Number(text));
      return;
    }

    if (st.kind === "promo") {
      await wizDrop(from.id);
      const acc = await findByTgId(sql, from.id);
      if (!acc) return;
      const ts = nowSec();
      const r = await activateCode(sql, { ...caps(settings), qrOldPercent: settings.qrOldPercent, qrUsesPerAccount: settings.qrUsesPerAccount, qrNewUserHours: settings.qrNewUserHours }, { code: text, accountId: acc.id, accountCreatedAt: acc.created_at, opId: `promo:${from.id}:${text}:${ts}` }, ts, deps.botToken ? telegramCreditNotifier(sql, deps.botToken) : undefined);
      return ctx.reply(r.ok ? `Код активирован: +${fmt(r.amount)}` : `Код не сработал: ${r.reason}`);
    }

    if (st.kind === "search") {
      await wizDrop(from.id);
      const acc = await findByTgId(sql, from.id);
      if (!acc) return;
      return showSearch(ctx, acc, text);
    }

    if (st.kind === "market_new") {
      // F-022: рынок выключили, пока шёл мастер — сбрасываем состояние.
      if (!(await isModuleOn(flags, "market"))) { await wizDrop(from.id); return ctx.reply(MARKET_OFF_TEXT); }
      const acc = await findByTgId(sql, from.id); if (!acc) return;
      if (st.step === 0) {
        if (text.length > 200) return ctx.reply("Название слишком длинное (до 200 символов). Напишите короче.");
        st.data.title = text; st.step = 1; await wizPut(from.id, st); return ctx.reply("Шаг 2: опишите, что нужно сделать и что получит исполнитель.");
      }
      if (st.step === 1) {
        if (text.length > 1000) return ctx.reply("Описание слишком длинное (до 1000 символов). Напишите короче.");
        st.data.description = text; st.step = 2; await wizPut(from.id, st); return ctx.reply("Шаг 3: цена в витах. Напишите целое число.");
      }
      if (st.step === 2) {
        const price = Number(text);
        if (!Number.isInteger(price) || price <= 0) return ctx.reply("Цена — целое положительное число в витах. Напишите ещё раз.");
        st.data.price = text; st.step = 3; await wizPut(from.id, st);
        const kb = new InlineKeyboard().text("Нужно фото или видео", "mn_proof:1").text("Без подтверждения", "mn_proof:0").row();
        return ctx.reply("Последний шаг: понадобится ли исполнителю подтверждение работы?", { reply_markup: kb });
      }
      return ctx.reply("Нажмите кнопку: понадобится ли исполнителю подтверждение работы?");
    }

    if (st.kind === "market_reject") {
      // F-022: рубильник рынка.
      if (!(await isModuleOn(flags, "market"))) { await wizDrop(from.id); return ctx.reply(MARKET_OFF_TEXT); }
      const acc = await findByTgId(sql, from.id); if (!acc) return;
      const applicationId = Number(st.data.applicationId);
      const reason = text === "-" ? "Заказчик отказался комментировать отказ." : text;
      await wizDrop(from.id);
      const result = await rejectMarketApplication(sql, { applicationId, authorId: acc.id, reason, ts: nowSec() });
      if (!result.ok) return ctx.reply(result.reason);
      const applicant = (await sql.all<{ tg_id: number | null }>("SELECT a.tg_id FROM market_applications ap JOIN accounts a ON a.id = ap.applicant_id WHERE ap.id = ?", applicationId))[0];
      await notifyTg(applicant?.tg_id, `Заявка #${applicationId} отклонена. Причина: ${reason}`);
      await replyOrRefresh(ctx, parseSource(st.data.source || undefined), `Заявка #${applicationId} отклонена. Участник получил причину.`);
      return;
    }

    if (st.kind === "market_delivery") {
      // F-022: рубильник рынка.
      if (!(await isModuleOn(flags, "market"))) { await wizDrop(from.id); return ctx.reply(MARKET_OFF_TEXT); }
      const acc = await findByTgId(sql, from.id); if (!acc) return;
      const orderId = Number(st.data.orderId);
      await wizDrop(from.id);
      const comment = text === "-" ? null : text;
      const result = await deliverMarketOrder(sql, { orderId, sellerId: acc.id, proofFileId: null, ts: nowSec() });
      if (!result.ok) return ctx.reply(result.reason);
      const order = (await sql.all<{ buyer_tg: number | null; lot_id: number }>("SELECT a.tg_id buyer_tg, o.lot_id FROM market_orders o JOIN accounts a ON a.id=o.buyer_id WHERE o.id=?", orderId))[0];
      if (order) {
        if (comment) await addMarketMessage(sql, { lotId: order.lot_id, orderId, senderId: acc.id, kind: "text", body: comment, fileId: null, ts: nowSec() });
        const kb = new InlineKeyboard().text("Принять работу", `market_confirm:${orderId}`).row().text("Открыть спор", `market_dispute_wiz:${orderId}`);
        await notifyTg(order.buyer_tg, `Исполнитель прислал работу по заказу #${orderId}${comment ? `: ${comment}` : ""}. Примите её или откройте спор.`, kb);
      }
      return ctx.reply(`Работа по заказу #${orderId} отправлена заказчику. Как только он её примет, виты поступят на ваш счёт.`);
    }

    if (st.kind === "market_dispute") {
      // F-022: рубильник рынка.
      if (!(await isModuleOn(flags, "market"))) { await wizDrop(from.id); return ctx.reply(MARKET_OFF_TEXT); }
      const acc = await findByTgId(sql, from.id); if (!acc) return;
      const orderId = Number(st.data.orderId);
      await wizDrop(from.id);
      const result = await disputeMarketOrder(sql, { orderId, accountId: acc.id, reason: text, ts: nowSec() });
      if (!result.ok) return ctx.reply(result.reason);
      await notifyAdmins(
        `Спор по заказу рынка #${orderId}: ${text}`,
        new InlineKeyboard().text("Разобрать споры", "admin_queue:market_disputes"),
      );
      return ctx.reply(`Спор по заказу #${orderId} передан администрации. Решение придёт сюда сообщением.`);
    }

    if (st.kind === "lot_message") {
      const admin = await findByTgId(sql, from.id);
      if (!admin) return;
      try { assertModerator(admin); } catch (e) { await wizDrop(from.id); return ctx.reply((e as Error).message); }
      // F-022: рубильник рынка.
      if (!(await isModuleOn(flags, "market"))) { await wizDrop(from.id); return ctx.reply(MARKET_OFF_TEXT); }
      const lotId = Number(st.data.lotId);
      await wizDrop(from.id);
      const lot = (await sql.all<{ tg_id: number | null; title: string }>("SELECT a.tg_id, l.title FROM market_lots l JOIN accounts a ON a.id = l.author_id WHERE l.id = ?", lotId))[0];
      if (!lot) return ctx.reply("Объявление не найдено.");
      await notifyTg(lot.tg_id, `Сообщение администрации по вашему заданию «${lot.title}»: ${text}`);
      return ctx.reply(`Сообщение отправлено автору задания «${lot.title}».`);
    }

    // S1-F05: подтверждение удаления аккаунта — только кнопкой, текст мастера не двигает.
    if (st.kind === "delme") {
      return ctx.reply("Нажмите кнопку подтверждения.");
    }

    if (st.kind === "report") {
      const acc = await findByTgId(sql, from.id);
      if (!acc) return;
      if (st.step === 0) {
        const kb = new InlineKeyboard();
        settings.reportTags.forEach((tag, i) => { kb.text(tag, `rep_tag:${i}`).row(); });
        return ctx.reply("Сначала выберите тему обращения кнопкой:", { reply_markup: kb });
      }
      await wizDrop(from.id);
      const rep = await createReport(sql, { accountId: acc.id, tag: st.data.tag!, text, refKind: null, refId: null }, nowSec());
      await notifyAdmins(
        `Новая жалоба — #${rep.tag} (${rep.number})\nОт: ${acc.login ?? "—"}\n${text}`,
        new InlineKeyboard().text("Открыть жалобу", `report:${rep.id}`),
      );
      return ctx.reply(reportAcceptedText(rep.number), { reply_markup: new InlineKeyboard().text("Мои жалобы", "myrep:0") });
    }

    if (st.kind === "report_answer") {
      const admin = await findByTgId(sql, from.id);
      if (!admin) return;
      // F-029: роль проверяется по свежей строке из БД, а не по состоянию на момент
      // открытия мастера: снятый модератор не должен ответить в 15-минутном окне.
      try { assertModerator(admin); } catch (e) { await wizDrop(from.id); return ctx.reply((e as Error).message); }
      await wizDrop(from.id);
      const rep = await answerReport(sql, { reportId: Number(st.data.reportId), answer: text, byId: admin.id }, nowSec());
      const author = (await sql.all<{ tg_id: number }>("SELECT a.tg_id FROM reports r JOIN accounts a ON a.id = r.account_id WHERE r.id = ?", rep.id))[0];
      await notifyTg(author?.tg_id, `Ответ на ваше обращение ${rep.number}: ${text}`);
      return ctx.reply(`Ответ на обращение ${rep.number} отправлен.`);
    }

    if (st.kind === "task_review") {
      const admin = await findByTgId(sql, from.id);
      if (!admin || (admin.role !== "owner" && admin.role !== "admin")) return ctx.reply("Недостаточно прав: отклики разбирает администрация.");
      const submissionId = Number(st.data.submissionId);
      // «-» — администратор не хочет указывать причину: участник узнаёт об этом прямо.
      const reason = text === "-" ? "Администратор отказался комментировать отказ." : text;
      await wizDrop(from.id);
      const result = await reviewSubmission(sql, caps(settings), { submissionId, approve: false, rejectReason: reason, reviewerId: admin.id, opId: `review-reject:${submissionId}:${admin.id}` }, nowSec());
      if (!result.ok) return ctx.reply(result.reason);
      const rows = await sql.all<{ tg_id: number | null; title: string }>("SELECT a.tg_id, t.title FROM task_submissions s JOIN accounts a ON a.id = s.account_id JOIN tasks t ON t.id = s.task_id WHERE s.id = ?", submissionId);
      await notifyTg(rows[0]?.tg_id, `Ваш отклик на задание «${rows[0]?.title ?? ""}» отклонён. Причина: ${reason}`);
      await replyOrRefresh(ctx, parseSource(st.data.source || undefined), `Отклик #${submissionId} отклонён. Участник получил причину.`);
      return;
    }

    if (st.kind === "task") {
      const d = st.data;
      const acc = await findByTgId(sql, from.id);
      if (!acc || (acc.role !== "owner" && acc.role !== "admin")) return ctx.reply("Недостаточно прав: задания создаёт администрация.");
      if (st.step === 0) {
        if (text.length > 200) return ctx.reply("Название слишком длинное (до 200 символов). Напишите короче.");
        d.title = text;
        await wizPut(from.id, { kind: "task", step: 1, data: d });
        return ctx.reply("Шаг 2: опишите, что нужно сделать. Если описания нет, отправьте «-».");
      }
      if (st.step === 1) {
        if (text !== "-" && text.length > 1000) return ctx.reply("Описание слишком длинное (до 1000 символов). Напишите короче или отправьте «-».");
        d.description = text === "-" ? "" : text;
        await wizPut(from.id, { kind: "task", step: 2, data: d });
        const { lo, hi } = priceBounds(settings);
        return ctx.reply(`Шаг 3: награда в витах. Напишите целое число от ${lo} до ${hi} — категория задания определится автоматически.`);
      }
      if (st.step === 2) {
        const price = Number(text);
        const category = categoryForPrice(price, settings);
        if (!category) {
          const { lo, hi } = priceBounds(settings);
          return ctx.reply(`Цена должна быть целым числом от ${lo} до ${hi} витов. Напишите цену ещё раз.`);
        }
        d.price = text;
        await wizPut(from.id, { kind: "task", step: 3, data: d });
        return ctx.reply("Шаг 4: как подтвердить выполнение?", { reply_markup: proofKeyboard() });
      }
      if (st.step === 3) {
        return ctx.reply("Нажмите кнопку: как подтвердить выполнение?", { reply_markup: proofKeyboard() });
      }
      // Последний шаг — число мест текстом («-» или число); кнопки обрабатывает tw_slots.
      return finishTaskCreationFor(ctx, st, text);
    }
  });
}

async function doTransfer(
  deps: Deps,
  ctx: { reply: (t: string) => Promise<unknown> },
  acc: AccountRow,
  login: string,
  amount: number,
): Promise<void> {
  const { sql, flags, settings } = deps;
  if (!(await isModuleOn(flags, "transfers"))) {
    return void (await ctx.reply("Переводы временно отключены: идут технические работы, ваши виты на месте."));
  }
  const target = await findByLogin(sql, login);
  if (!target || target.deleted_at !== null) return void (await ctx.reply(`Участник с логином ${login.toUpperCase()} не найден. Проверьте логин: он виден у получателя в /me.`));
  try {
    assertActive(target);
  } catch (e) {
    return void (await ctx.reply((e as Error).message));
  }
  if (!Number.isInteger(amount) || amount < settings.transferMin) return void (await ctx.reply(`Сумма перевода — целое число не меньше ${settings.transferMin} витов.`));

  const ts = nowSec();
  const rate = await checkTransferRate(flags, settings, acc.id, target.id, ts);
  if (!rate.ok) return void (await ctx.reply(rate.reason));

  const opId = `tr:${acc.id}:${target.id}:${amount}:${ts}:${Math.floor(Math.random() * 1e9)}`;
  try {
    await transfer(sql, { fromId: acc.id, toId: target.id, amount }, opId, ts, deps.botToken ? telegramCreditNotifier(sql, deps.botToken) : undefined);
  } catch (e) {
    if (e instanceof DomainError) return void (await ctx.reply(e.message));
    if (/insufficient funds/.test(String((e as Error).message ?? e))) return void (await ctx.reply(`Недостаточно витов: на счёте ${fmt(await balanceOf(sql, acc.id))}.`));
    throw e;
  }
  await registerTransfer(flags, settings, acc.id, target.id, ts);
  await ctx.reply(`Переведено ${fmt(amount)} участнику ${target.login}. Остаток: ${fmt(await balanceOf(sql, acc.id))}`);
}
