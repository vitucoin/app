import { InlineKeyboard } from "grammy";
import { isModuleOn } from "../flags";
import { nowSec } from "../time";
import { findByTgId, setNick } from "../domain/accounts";
import { assertModerator } from "../domain/roles";
import { activateCode } from "../domain/codes";
import { reviewSubmission, submitTask } from "../domain/tasks";
import { answerReport, createReport } from "../domain/reports";
import { addMarketMessage, deliverMarketOrder, disputeMarketOrder, rejectMarketApplication, marketGross } from "../domain/market";
import { telegramCreditNotifier } from "../notifications";
import { reportAcceptedText } from "./text";
import type { SharedCtx } from "./shared";
import { MARKET_OFF_TEXT, caps, doTransfer, fmt, parseSource } from "./shared";
import { showSearch } from "./core";
import { categoryForPrice, finishTaskCreationFor, priceBounds, proofKeyboard } from "./tasks-ui";

/**
 * Catch-all диспетчер текстовых сообщений мастеров. Регистрируется ПОСЛЕДНИМ
 * среди всех обработчиков: grammy матчит middleware в порядке регистрации,
 * и этот перехватывает любой текст, если активно состояние мастера.
 */
export function registerWizardsText(sh: SharedCtx): void {
  const bot = sh.bot;
  const { sql, flags, settings, deps } = sh;
  const { wizGet, wizPut, wizDrop, notifyTg, notifyAdmins, replyOrRefresh } = sh;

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
      return showSearch(sh, ctx, acc, text);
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
        st.data.description = text; st.step = 2; await wizPut(from.id, st);
        return ctx.reply(`Шаг 3: сумма исполнителю в витах — столько он получит на руки. Напишите целое число (заказчику спишется больше: +${settings.marketFeePercent}% комиссия рынка).`);
      }
      if (st.step === 2) {
        const price = Number(text);
        if (!Number.isInteger(price) || price <= 0) return ctx.reply("Сумма — целое положительное число в витах. Напишите ещё раз.");
        st.data.price = text; st.step = 3; await wizPut(from.id, st);
        const gross = marketGross(price, settings.marketFeePercent);
        const kb = new InlineKeyboard().text("Нужно фото или видео", "mn_proof:1").text("Без подтверждения", "mn_proof:0").row();
        const who = st.data.lotKind === "offer" ? "Заказчику спишется" : "С вас спишется";
        return ctx.reply(`Исполнитель получит: ${fmt(price)}\n${who} при одобрении: ${fmt(gross)} (включая комиссию рынка ${fmt(gross - price)}).\n\nПоследний шаг: понадобится ли исполнителю подтверждение работы?`, { reply_markup: kb });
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
      return finishTaskCreationFor(sh, ctx, st, text);
    }
  });
}
