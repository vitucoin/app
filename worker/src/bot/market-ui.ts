import { InlineKeyboard } from "grammy";
import type { AccountRow } from "../types";
import { isModuleOn } from "../flags";
import { nowSec } from "../time";
import { balanceOf, findByTgId } from "../domain/accounts";
import { assertModerator } from "../domain/roles";
import {
  addMarketMessage,
  applyToMarketLot,
  approveMarketApplication,
  confirmMarketOrder,
  createMarketLot,
  deliverMarketOrder,
  listMarketLots,
  marketGross,
  rateOrder,
  resolveMarketDispute,
} from "../domain/market";
import { escHtml } from "./text";
import type { MoPages, SharedCtx } from "./shared";
import { MARKET_OFF_TEXT, fmt, moData, moPages, navKb, parseSource } from "./shared";

/** Кнопки оценки 1–5 для заказа (order_rate) или участника (school_rate). */
function scoreKeyboard(prefix: string, id: number): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (let s = 1; s <= 5; s++) kb.text(String(s), `${prefix}:${id}:${s}`);
  return kb.row();
}

export function registerMarketUi(sh: SharedCtx): void {
  const bot = sh.bot;
  const { sql, flags, settings } = sh;
  const { wizGet, wizPut, wizDrop, notifyTg, notifyAdmins, loginMap, replyOrRefresh } = sh;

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
        const gross = marketGross(lot.price, settings.marketFeePercent);
        const priceLine = gross === lot.price
          ? `Сумма: ${fmt(lot.price)}`
          : `Исполнитель получит: ${fmt(lot.price)} · заказчику спишется ${fmt(gross)} (+${settings.marketFeePercent}% комиссия)`;
        lines.push(`${isOffer ? "Услуга" : "Задание"} #${lot.id}: ${lot.title}\n${lot.description}\n${priceLine} · ${who}: ${authors.get(lot.author_id) ?? "—"}${lot.proof_required ? "\nПонадобится фото или видео результата" : ""}`);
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

  /**
   * /myorders: заявки, заказы и отклики постранично (по 3 в разделе) и с обновлением
   * на месте: действия и листание редактируют то же сообщение, а не плодят новые.
   * Номера страниц разделов живут в callback-данных кнопок (mo:<inc>:<ord>:<out>:<sub>).
   */
  const MO_PAGE = 3;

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
        const isBuyer = o.buyer_id === acc.id;
        const side = isBuyer ? `заказчик, исполнитель ${escHtml(o.seller_login ?? "—")}` : `исполнитель, заказчик ${escHtml(o.buyer_login ?? "—")}`;
        const title = escHtml(o.title);
        // amount — валовая сумма (зарезервировано с заказчика), fee — комиссия
        // рынка в казне, amount - fee — выплата исполнителю.
        const money = isBuyer
          ? `Зарезервировано ${fmt(o.amount)} (исполнителю ${fmt(o.amount - o.fee)} + комиссия ${fmt(o.fee)}).`
          : `Выплата вам ${fmt(o.amount - o.fee)}.`;
        if (o.status === "held") {
          sections.push(`Заказ #${o.id} «${title}»: в работе (${side}). ${money}`);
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

  // refreshSource (shared) обновляет /myorders после действий — представление доступно через holder.
  sh.views.myOrdersView = myOrdersView;

  /** История завершённых заказов, заявок и откликов: отдельно, чтобы не висела в основном экране. */
  async function myOrdersArchive(acc: AccountRow, page: number): Promise<{ text: string; kb: InlineKeyboard }> {
    const rows = await sql.all<{ id: number; kind: string; title: string; status: string; reject_reason: string | null; amount: number; fee: number; buyer_id: number }>(
      `SELECT o.id, 'order' AS kind, l.title, o.status, NULL AS reject_reason, o.amount, o.fee, o.buyer_id
       FROM market_orders o JOIN market_lots l ON l.id = o.lot_id
       WHERE (o.buyer_id = ? OR o.seller_id = ?) AND o.status IN ('released','refunded')
       UNION ALL
       SELECT a.id, 'application' AS kind, l.title, a.status, a.reject_reason, 0 AS amount, 0 AS fee, 0 AS buyer_id
       FROM market_applications a JOIN market_lots l ON l.id = a.lot_id
       WHERE a.applicant_id = ? AND a.status IN ('approved','rejected')
       UNION ALL
       SELECT s.id, 'submission' AS kind, t.title, s.status, s.reject_reason, 0 AS amount, 0 AS fee, 0 AS buyer_id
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
      if (r.kind === "order") {
        // Сумма в истории — со своей стороны: заказчик видит, сколько было
        // зарезервировано/вернулось, исполнитель — сколько выплачено.
        const sum = r.buyer_id === acc.id ? fmt(r.amount) : fmt(r.amount - r.fee);
        return `Заказ #${r.id} «${escHtml(r.title)}»: ${label[r.status] ?? r.status} ${sum}.`;
      }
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

  bot.callbackQuery(/^nav_orders$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const { text, kb } = await myOrdersView(acc, moPages());
    navKb(kb);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
  });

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
}
