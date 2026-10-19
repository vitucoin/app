import { InlineKeyboard, type Context } from "grammy";
import type { AccountRow } from "../types";
import { DomainError } from "../types";
import { isModuleOn } from "../flags";
import { nowSec } from "../time";
import { audit } from "../audit";
import { balanceOf, deleteAccount, findById, findByLogin, findByTgId, systemAccountId } from "../domain/accounts";
import { history } from "../domain/money";
import { activateCode } from "../domain/codes";
import { telegramCreditNotifier } from "../notifications";
import { getProfile, rateSchool } from "../domain/profiles";
import { searchByLogin } from "../domain/search";
import { helpText, historyLine, profileText, roleLabel, startText } from "./text";
import type { SharedCtx } from "./shared";
import { caps, doTransfer, ensureUser, fmt, navKb } from "./shared";

async function profileCard(sh: SharedCtx, ctx: Context, viewerId: number, target: AccountRow): Promise<void> {
  const p = await getProfile(sh.sql, target.id);
  const kb = new InlineKeyboard();
  const canRate = viewerId !== target.id;
  if (canRate) {
    for (let s = 1; s <= 5; s++) kb.text(String(s), `school_rate:${target.id}:${s}`);
    kb.row();
  }
  const hint = canRate ? "\n\nПоставьте школьную оценку (1 — плохо, 5 — отлично):" : "";
  await ctx.reply(`${profileText(p)}${hint}`, { parse_mode: "HTML", ...(kb.inline_keyboard.length ? { reply_markup: kb } : {}) });
}

export async function showSearch(sh: SharedCtx, ctx: Context, viewer: AccountRow, query: string): Promise<void> {
  const found = await searchByLogin(sh.sql, query, 5);
  if (!found.length) {
    // Запрос из одних спецсимволов — не «участник не найден», а «поиск не дал результатов».
    const prefix = query.trim().toUpperCase().replace(/[%_]/g, "");
    if (!prefix) return void (await ctx.reply("Поиск не дал результатов. Логин — 6 символов из латиницы и цифр, как в /me у получателя."));
    return void (await ctx.reply(`Участник с логином «${query.trim().toUpperCase()}» не найден. Логин — 6 символов, как в /me у получателя.`));
  }
  if (found.length === 1) return profileCard(sh, ctx, viewer.id, found[0]!);
  const kb = new InlineKeyboard();
  for (const a of found) kb.text(a.nick ? `${a.login} · ${a.nick}` : String(a.login), `search_pick:${a.id}`).row();
  await ctx.reply("Нашлось несколько участников с похожими логинами. Выберите нужного:", { reply_markup: kb });
}

export function registerCore(sh: SharedCtx): void {
  const bot = sh.bot;
  const { sql, flags, settings, deps } = sh;
  const { wizPut, wizGet, wizDrop } = sh;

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
    const counterparties = await sh.loginMap(slice.filter((r) => r.counterparty != null).map((r) => r.counterparty!));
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

  // --- поиск и профили ---

  bot.command("search", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    const q = (ctx.match?.toString() ?? "").trim();
    if (!q) {
      await wizPut(ctx.from!.id, { kind: "search", step: 0, data: {} });
      return ctx.reply("Напишите логин участника — 6 символов, например AB12CD. Можно ввести только начало: покажу всех подходящих.");
    }
    await showSearch(sh, ctx, acc, q);
  });

  bot.callbackQuery(/^search_pick:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const target = await findById(sql, Number(ctx.match[1]));
    if (!target || target.deleted_at !== null) return ctx.answerCallbackQuery("Участник не найден");
    await ctx.answerCallbackQuery();
    await profileCard(sh, ctx, acc.id, target);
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
    await profileCard(sh, ctx, acc.id, target);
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
}
