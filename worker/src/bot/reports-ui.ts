import { InlineKeyboard } from "grammy";
import type { AccountRow } from "../types";
import { isModuleOn } from "../flags";
import { nowSec } from "../time";
import { findByTgId } from "../domain/accounts";
import { assertModerator } from "../domain/roles";
import { claimReport, closeReport, listOpenReports, reportsOf } from "../domain/reports";
import { myReportsText, reportStatusLabel } from "./text";
import type { SharedCtx } from "./shared";
import { navKb } from "./shared";

export function registerReportsUi(sh: SharedCtx): void {
  const bot = sh.bot;
  const { sql, flags, settings } = sh;
  const { wizPut } = sh;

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
    // Взятые в работу остаются в списке: админ не должен терять жалобу, выйдя из карточки.
    const rows = await listOpenReports(sql, tag, page, 3);
    const kb = new InlineKeyboard();
    for (const r of rows) kb.text(`#${r.number} ${r.tag}${r.status === "in_progress" ? " (в работе)" : ""}`, `report:${r.id}`).row();
    if (page > 0) kb.text("◀", `reports:${page - 1}:${tag ?? ""}`);
    if (rows.length === 3) kb.text("▶", `reports:${page + 1}:${tag ?? ""}`);
    if (page > 0 || rows.length === 3) kb.row();
    kb.text("Обновить", `reports:${page}:${tag ?? ""}`).row();
    kb.text("Назад", "admin_menu");
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(rows.map((r) => `${r.number} [${r.tag}]${r.status === "in_progress" ? " [в работе]" : ""} ${r.text ?? ""}`).join("\n") || "Новых жалоб и взятых в работу нет.", { reply_markup: kb });
  });

  bot.callbackQuery(/^report:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    const rows = await sql.all<{ number: string; tag: string; text: string | null; status: string }>("SELECT number, tag, text, status FROM reports WHERE id = ?", Number(ctx.match![1]));
    const r = rows[0];
    if (!r) return ctx.answerCallbackQuery("Жалоба не найдена");
    // «Взять в работу» есть только у новой жалобы; взятую видно в списке и в карточке.
    const kb = new InlineKeyboard();
    if (r.status === "new") kb.text("Взять в работу", `report_claim:${ctx.match![1]}`).row();
    kb.text("Ответить", `report_answer:${ctx.match![1]}`).row();
    if (r.status !== "closed") kb.text("Закрыть", `report_close:${ctx.match![1]}`).row();
    kb.text("К списку жалоб", `reports:0:`).row().text("Назад", "admin_menu");
    await ctx.reply(`Жалоба ${r.number}\nТема: ${r.tag}\n${r.text ?? ""}\nСтатус: ${reportStatusLabel(r.status)}`, { reply_markup: kb });
    await ctx.answerCallbackQuery();
  });

  bot.callbackQuery(/^report_claim:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return;
    try {
      assertModerator(acc);
      const r = await claimReport(sql, Number(ctx.match![1]), acc.id, nowSec());
      // Карточка отправлена отдельным сообщением: правим её на месте, чтобы
      // кнопка «Взять в работу» не висела у уже взятой жалобы.
      try {
        await ctx.editMessageText(`Жалоба ${r.number}\nТема: ${r.tag}\n${r.text ?? ""}\nСтатус: ${reportStatusLabel(r.status)}`, {
          reply_markup: new InlineKeyboard()
            .text("Ответить", `report_answer:${ctx.match![1]}`).row()
            .text("Закрыть", `report_close:${ctx.match![1]}`).row()
            .text("К списку жалоб", "reports:0:").row()
            .text("Назад", "admin_menu"),
        });
      } catch { /* карточка могла уйти в чужом сообщении — всплывашки достаточно */ }
      await ctx.answerCallbackQuery(`Обращение ${r.number} взято в работу`);
    }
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

  // Отправка уведомлений и создание/ответ на обращение живут в диспетчере мастеров (wizards-text).
}
