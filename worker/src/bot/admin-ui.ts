import { InlineKeyboard, InputFile } from "grammy";
// qr-image генерирует PNG через zlib (без canvas) — работает в Workers с nodejs_compat.
// qrcode.toBuffer/toDataURL в workerd недоступны (browser-сборка, нет canvas).
// eslint-disable-next-line @typescript-eslint/no-var-requires
import qr from "qr-image";
import { DomainError } from "../types";
import { MODULES, allFlags, isModuleOn, setFlag } from "../flags";
import { listSettableKeys, setSetting } from "../settings";
import { fmtTs, nowSec } from "../time";
import { audit } from "../audit";
import { assertModerator, assertOwner, canRepair, canUseTestGrant } from "../domain/roles";
import { balanceOf, findByLogin, findByTgId, setRole, systemAccountId } from "../domain/accounts";
import { accrue, correct, testGrant } from "../domain/money";
import { codeActivations, createCode, deleteCode, listCodes } from "../domain/codes";
import { pendingSubmissions, pendingTaskRewards } from "../domain/tasks";
import { listOpenReports, listReports } from "../domain/reports";
import { closeMarketLot, marketGross, moderateMarketLot } from "../domain/market";
import { escHtml, roleLabel } from "./text";
import type { SharedCtx } from "./shared";
import { MARKET_OFF_TEXT, caps, fmt, parseSource } from "./shared";

const ADMIN_MENU_TEXT = [
  "<b>Административные очереди</b>",
  "• Жалобы — обращения участников к администрации.",
  "• Отклики на задания — школьники прислали выполнение школьного задания; проверить и одобрить или отклонить.",
  "• Начисления наград — одобренные отклики, по которым владелец проводит выплату.",
  "• Задания рынка на модерации — школьники предлагают свои задания; опубликовать или отклонить.",
  "• Опубликованные задания рынка — всё, что уже висит на рынке; можно прочитать, снять или написать автору.",
  "• Споры по заказам — заказчик и исполнитель не сошлись; решить, кому достанутся виты.",
].join("\n");

export function adminMenuKb(): InlineKeyboard {
  return new InlineKeyboard()
    .text("Жалобы", "admin_queue:reports").text("Отклики на задания", "admin_queue:task_submissions").row()
    .text("Начисления наград", "admin_queue:rewards").text("Задания рынка на модерации", "admin_queue:market_lots").row()
    .text("Опубликованные задания рынка", "admin_queue:market_published").text("Споры по заказам", "admin_queue:market_disputes");
}

export function registerAdminUi(sh: SharedCtx): void {
  const bot = sh.bot;
  const { sql, flags, settings, deps } = sh;
  const { wizPut, notifyTg, loginMap, replyOrRefresh } = sh;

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
      reports: "Жалобы участников (новые и взятые в работу). Нажмите на жалобу, чтобы открыть её.",
      task_submissions: "Отклики школьников на задания. Проверьте доказательство и одобрите или отклоните.",
      rewards: "Одобренные отклики: награду начисляет владелец кнопкой «Начислить».",
      market_lots: "Задания и услуги школьников, ожидающие публикации на рынке. Одобрите или отклоните.",
      market_published: "Опубликованные задания и услуги рынка. Нажмите, чтобы прочитать, снять с публикации или написать автору.",
      market_disputes: "Споры по заказам рынка: решите, кому достанутся зарезервированные виты — заказчику или исполнителю.",
    };
    const items: QueueItem[] = [];
    if (kind === "reports") {
      // Взятые в работу тоже показываем: иначе админ выходит из карточки и не может вернуться к жалобе.
      const rows = await listOpenReports(sql);
      const authors = await loginMap(rows.map((r) => r.account_id));
      for (const r of rows) items.push({ text: `Жалоба #${r.tag} (${r.number}) от ${authors.get(r.account_id) ?? "—"}${r.status === "in_progress" ? " — в работе" : ""}: ${r.text ?? ""}`, buttons: [{ label: `#${r.tag} (${r.number})`, data: `report:${r.id}` }] });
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

  // refreshSource (shared) обновляет очередь после действий — представление доступно через holder.
  sh.views.queueView = queueView;

  function emptyQueueText(kind: string): string {
    const map: Record<string, string> = {
      reports: "Новых жалоб и взятых в работу нет.",
      task_submissions: "Откликов на рассмотрении нет.",
      rewards: "Начислений в очереди нет.",
      market_lots: "На модерации ничего нет.",
      market_published: "Опубликованных заданий нет.",
      market_disputes: "Споров нет.",
    };
    return map[kind] ?? "Очередь пуста.";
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
    const gross = marketGross(lot.price, settings.marketFeePercent);
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `${lot.lot_kind === "offer" ? "Услуга" : "Задание"} #${lot.id} (${state})\nНазвание: ${lot.title}\nОписание: ${lot.description ?? "—"}\nИсполнитель получит: ${fmt(lot.price)}\nЗаказчику спишется: ${fmt(gross)} (комиссия ${fmt(gross - lot.price)})\nАвтор: ${lot.author_login ?? "—"}`,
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
}
