import { Bot, InlineKeyboard } from "grammy";
import type { AccountRow, Sql } from "../types";
import { DomainError } from "../types";
import type { FlagStore, WizardState, WizardStore } from "../flags";
import { kvWizardStore } from "../flags";
import { allFlags, isModuleOn, setFlag } from "../flags";
import type { Settings } from "../settings";
import { setSetting } from "../settings";
import { nowSec } from "../time";
import { secureRand } from "../logins";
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
  findByLogin,
  findByTgId,
  freeze,
  register,
  ensureConfiguredOwner,
  setRole,
  systemAccountId,
  unfreeze,
} from "../domain/accounts";
import { accrue, correct, history, testGrant, transfer } from "../domain/money";
import { activateCode, codeActivations, createCode, listCodes } from "../domain/codes";
import { createTask, listOpenTasks, pendingSubmissions, pendingTaskRewards, reviewSubmission, submitTask, grantApprovedTaskReward } from "../domain/tasks";
import { answerReport, claimReport, closeReport, createReport, listReports, reportsOf } from "../domain/reports";
import { checkTransferRate, registerTransfer } from "../ratelimit";
import { telegramCreditNotifier } from "../notifications";
import { fmtAmount } from "../format";
import { myReportsText, reportAcceptedText, startText } from "./text";
import { createMarketLot, listMarketLots, applyToMarketLot, approveMarketApplication, rejectMarketApplication, deliverMarketOrder, confirmMarketOrder, disputeMarketOrder, rateOrder, addMarketMessage, moderateMarketLot, resolveMarketDispute } from "../domain/market";
import { getProfile } from "../domain/profiles";

export interface Deps {
  sql: Sql;
  flags: FlagStore;
  settings: Settings;
  rand: () => number;
  testMode: boolean;
  botToken?: string;
  wizards?: WizardStore;
  kv?: KVNamespace;
}

const caps = (s: Settings) => ({ capMonth: s.capMonth, capDay: s.capDay, capSeason: s.capSeason });

const fmt = fmtAmount;

async function ensureUser(deps: Deps, tgId: number, nick: string | null, tgUsername: string | null): Promise<AccountRow> {
  const existing = await findByTgId(deps.sql, tgId);
  if (existing) return assertActive(await ensureConfiguredOwner(deps.sql, existing, nowSec()));
  if (!(await isModuleOn(deps.flags, "signup"))) throw new DomainError("регистрация временно закрыта: идут технические работы");
  return register(deps.sql, deps.settings, deps.rand, { tgId, nick, tgUsername }, nowSec());
}

const wizKey = (chatId: number) => `wiz:${chatId}`;

export function registerHandlers(bot: Bot, deps: Deps): void {
  const { sql, flags, settings } = deps;
  const wizards = deps.wizards ?? kvWizardStore(deps.kv!);
  const wizGet = (chatId: number) => wizards.get(chatId);
  const wizPut = (chatId: number, st: WizardState) => wizards.put(chatId, st, 900);
  const wizDrop = (chatId: number) => wizards.delete(chatId);

  bot.command("start", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const ts = nowSec();
    const acc = await ensureUser(deps, from.id, from.first_name ?? null, from.username ?? null);
    const startParam = ctx.match?.toString().trim();
    let codeLine = "";
    if (startParam && (await isModuleOn(flags, "promo"))) {
      const r = await activateCode(sql, { ...caps(settings), qrOldPercent: settings.qrOldPercent, qrUsesPerAccount: settings.qrUsesPerAccount, qrNewUserHours: settings.qrNewUserHours }, { code: startParam, accountId: acc.id, accountCreatedAt: acc.created_at, opId: `start:${from.id}:${startParam}:${ts}` }, ts);
      codeLine = r.ok
        ? `\n\nКод активирован: +${fmt(r.amount)}${r.isNewUser ? "" : " (для зарегистрированных)"}`
        : `\n\nКод не сработал: ${r.reason}`;
    }
    // Приветствие объясняет новичку, зачем этот бот; логин и баланс считаются после активации кода.
    await ctx.reply(`${startText(String(acc.login ?? ""), await balanceOf(sql, acc.id))}${codeLine}`, { parse_mode: "HTML" });
  });

  bot.command("me", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала /start");
    await ctx.reply(`Логин: ${acc.login}\nНик: ${acc.nick ?? "—"}\nРоль: ${acc.role}${acc.is_duty ? " (дежурный)" : ""}\nБаланс: ${fmt(await balanceOf(sql, acc.id))}`);
  });

  bot.command("balance", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала /start");
    await ctx.reply(fmt(await balanceOf(sql, acc.id)));
  });

  bot.command("history", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала /start");
    const rows = await history(sql, acc.id, 10);
    if (!rows.length) return ctx.reply("Операций пока нет");
    const lines = rows.map((r) => `${r.direction === "in" ? "+" : "−"}${fmt(r.amount)} · ${r.kind}${r.reason ? ` · ${r.reason}` : ""} · #${r.id}`);
    await ctx.reply(lines.join("\n"));
  });

  bot.command("send", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.reply("Сначала /start");
    const parts = (ctx.match?.toString() ?? "").trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) {
      await wizPut(from.id, { kind: "send", step: 0, data: {} });
      return ctx.reply("Формат: /send ЛОГИН СУММА\nИли напишите логин получателя следующим сообщением.");
    }
    await doTransfer(deps, ctx, acc, parts[0]!, Number(parts[1]));
  });

  bot.command("promo", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.reply("Сначала /start");
    if (!(await isModuleOn(flags, "promo"))) return ctx.reply("Активация кодов временно отключена: идут технические работы, ваши виты на месте");
    const code = (ctx.match?.toString() ?? "").trim();
    if (!code) return ctx.reply("Формат: /promo КОД");
    const ts = nowSec();
    const r = await activateCode(sql, { ...caps(settings), qrOldPercent: settings.qrOldPercent, qrUsesPerAccount: settings.qrUsesPerAccount, qrNewUserHours: settings.qrNewUserHours }, { code, accountId: acc.id, accountCreatedAt: acc.created_at, opId: `promo:${from.id}:${code}:${ts}` }, ts, deps.botToken ? telegramCreditNotifier(sql, deps.botToken) : undefined);
    await ctx.reply(r.ok ? `Код активирован: +${fmt(r.amount)}` : `Код не сработал: ${r.reason}`);
  });

  bot.command("tasks", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    if (!(await isModuleOn(flags, "tasks"))) return ctx.reply("Задания временно отключены");
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.reply("Сначала /start");
    const rows = await listOpenTasks(sql, nowSec());
    if (!rows.length) return ctx.reply("Открытых заданий нет");
    for (const t of rows) {
      const kb = new InlineKeyboard().text("Откликнуться", `task:apply:${t.id}`);
      await ctx.reply(`#${t.id} ${t.title}\n${t.description ?? ""}\nНаграда: ${fmt(t.price)}${t.slots !== null ? ` · мест: ${t.slots - t.taken_count}` : ""}${t.proof === "required" ? "\nНужно приложить фото" : t.proof === "optional" ? "\nМожно приложить фото или текст" : "\nПодтверждение не требуется"}`, { reply_markup: kb });
    }
  });

  bot.on("message:photo", async (ctx, next) => {
    const from=ctx.from;if(!from)return next();const st=await wizGet(from.id);if(!st||st.kind!=="task_apply")return next();
    const acc=await findByTgId(sql,from.id);if(!acc)return;const photo="photo" in ctx.message?ctx.message.photo:undefined;const file=photo?.at(-1)?.file_id??null;const comment="text" in ctx.message&&typeof ctx.message.text==="string"?ctx.message.text.trim():null;const taskId=Number(st.data.taskId);const result=await submitTask(sql,{taskId,accountId:acc.id,proofFileId:file,comment:comment==="-"?null:comment},nowSec());if(!result.ok)return ctx.reply(result.reason);await wizDrop(from.id);const task=(await sql.all<{title:string}>("SELECT title FROM tasks WHERE id=?",taskId))[0]!;await ctx.reply(`Отклик отправлен на рассмотрение. Номер заявки #${result.submissionId}.`);const admins=await sql.all<{tg_id:number}>("SELECT tg_id FROM accounts WHERE role IN ('owner','admin') AND deleted_at IS NULL AND tg_id IS NOT NULL");for(const admin of admins)await bot.api.sendMessage(admin.tg_id,`Новая заявка #${result.submissionId} на задание «${task.title}». Очередь: /queue`);
  });

  bot.callbackQuery(/^task:apply:(\d+)$/, async (ctx) => {
    const from = ctx.from;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    if (!(await isModuleOn(flags, "tasks"))) return ctx.answerCallbackQuery("Задания временно отключены");
    const taskId = Number(ctx.match[1]);
    const taskRows = await sql.all<{ proof: string }>("SELECT proof FROM tasks WHERE id = ?", taskId);
    if (!taskRows[0]) return ctx.answerCallbackQuery("Задание не найдено");
    await wizPut(from.id, { kind: "task_apply", step: 0, data: { taskId: String(taskId) } });
    await ctx.answerCallbackQuery();
    await ctx.reply(taskRows[0].proof === "required" ? "Пришлите фото доказательства выполнения." : "Пришлите фото или текстовое доказательство. Если оно не требуется — отправьте «-».");
  });

  bot.command("report", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.reply("Сначала /start");
    if (!(await isModuleOn(flags, "reports"))) return ctx.reply("Приём обращений временно отключён");
    const kb = new InlineKeyboard();
    settings.reportTags.forEach((tag, i) => {
      kb.text(tag, `rep_tag:${i}`).row();
    });
    await wizPut(from.id, { kind: "report", step: 0, data: {} });
    await ctx.reply("Выберите тэг обращения:", { reply_markup: kb });
  });

  /** "Мои жалобы": страница истории обращений автора. Кнопки листают по PAGE_SIZE записей. */
  const MY_REPORTS_PAGE = 5;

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
    if (!acc) return ctx.reply("Сначала /start");
    const { text, kb } = await myReportsPage(acc, 0);
    await ctx.reply(text, kb.inline_keyboard.length ? { reply_markup: kb } : undefined);
  });

  bot.callbackQuery(/^myrep:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("сначала /start");
    const { text, kb } = await myReportsPage(acc, Number(ctx.match![1]));
    await ctx.editMessageText(text, kb.inline_keyboard.length ? { reply_markup: kb } : undefined);
    await ctx.answerCallbackQuery();
  });

  async function notifyAdmins(text: string): Promise<void> {
    const admins = await sql.all<{ tg_id: number }>("SELECT tg_id FROM accounts WHERE role IN ('admin','owner') AND tg_id IS NOT NULL AND deleted_at IS NULL");
    const configuredChat = Number(settings.adminChatId);
    const recipients = new Set(admins.map((admin) => admin.tg_id));
    if (Number.isSafeInteger(configuredChat) && configuredChat !== 0) recipients.add(configuredChat);
    for (const chatId of recipients) {
      try { await bot.api.sendMessage(chatId, text, { reply_markup: new InlineKeyboard().text("Жалобы", "reports:0:") }); } catch (error) { console.error("admin notification failed:", String(error).slice(0, 200)); }
    }
  }

  bot.command("reports", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try { assertModerator(acc); } catch (e) { return ctx.reply((e as Error).message); }
    const kb = new InlineKeyboard();
    settings.reportTags.forEach((tag) => kb.text(tag, `reports:0:${tag}`).row());
    kb.text("Все", "reports:0:");
    await ctx.reply("Фильтр жалоб по тэгу:", { reply_markup: kb });
  });

  bot.callbackQuery(/^reports:(\d+):([^]*)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    const page = Number(ctx.match![1]);
    const tag = ctx.match![2] || null;
    const rows = await listReports(sql, "new", tag, page, 10);
    const kb = new InlineKeyboard();
    for (const r of rows) kb.text(`#${r.number} ${r.tag}`, `report:${r.id}`).row();
    if (page > 0) kb.text("Назад", `reports:${page - 1}:${tag ?? ""}`);
    if (rows.length === 10) kb.text("Дальше", `reports:${page + 1}:${tag ?? ""}`);
    await ctx.editMessageText(rows.map((r) => `${r.number} [${r.tag}] ${r.text ?? ""}`).join("\n") || "жалоб нет", { reply_markup: kb });
    await ctx.answerCallbackQuery();
  });

  bot.callbackQuery(/^report:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc) return ctx.answerCallbackQuery("сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    const rows = await sql.all<{ number: string; tag: string; text: string | null; status: string }>("SELECT number, tag, text, status FROM reports WHERE id = ?", Number(ctx.match![1]));
    const r = rows[0];
    if (!r) return ctx.answerCallbackQuery("жалоба не найдена");
    const kb = new InlineKeyboard().text("Взять в работу", `report_claim:${ctx.match![1]}`).row().text("Ответить", `report_answer:${ctx.match![1]}`).row().text("Закрыть", `report_close:${ctx.match![1]}`);
    await ctx.reply(`${r.number} [${r.tag}]\n${r.text ?? ""}\nСтатус: ${r.status}`, { reply_markup: kb });
    await ctx.answerCallbackQuery();
  });

  bot.callbackQuery(/^report_claim:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return;
    try { assertModerator(acc); const r = await claimReport(sql, Number(ctx.match![1]), acc.id, nowSec()); await ctx.answerCallbackQuery(`${r.number} взята в работу`); }
    catch (e) { await ctx.answerCallbackQuery((e as Error).message); }
  });

  bot.callbackQuery(/^report_answer:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return;
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    await wizPut(ctx.from.id, { kind: "report_answer", step: 0, data: { reportId: ctx.match![1]! } });
    await ctx.answerCallbackQuery(); await ctx.reply("Напишите ответ пользователю одним сообщением.");
  });

  bot.callbackQuery(/^report_close:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return;
    try { assertModerator(acc); const r = await closeReport(sql, Number(ctx.match![1]), acc.id, nowSec()); await ctx.answerCallbackQuery(`${r.number} закрыта`); }
    catch (e) { await ctx.answerCallbackQuery((e as Error).message); }
  });

  bot.callbackQuery(/^rep_tag:(\d+)$/, async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const idx = Number(ctx.match![1]);
    const tag = settings.reportTags[idx];
    if (!tag) return ctx.answerCallbackQuery("неизвестный тэг");
    await wizPut(from.id, { kind: "report", step: 1, data: { tag } });
    await ctx.answerCallbackQuery(tag);
    await ctx.reply("Опишите проблему одним сообщением.");
  });

  bot.command("market", async (ctx) => {
    const from = ctx.from; if (!from) return;
    const acc = await findByTgId(sql, from.id); if (!acc) return ctx.reply("Сначала /start");
    const rows = await listMarketLots(sql);
    if (!rows.length) return ctx.reply("На рынке пока нет заданий.");
    for (const lot of rows) await ctx.reply(`#${lot.id} ${lot.title}
${lot.description}
Цена: ${fmt(lot.price)}`, {reply_markup: new InlineKeyboard().text("Взять задание", `market_apply:${lot.id}`)});
  });

  bot.callbackQuery(/^market_apply:(\d+)$/, async (ctx) => {
    const applicant = await findByTgId(sql, ctx.from.id);
    if (!applicant) return ctx.answerCallbackQuery("Сначала /start");
    const lotId = Number(ctx.match[1]);
    const result = await applyToMarketLot(sql, {lotId, applicantId: applicant.id, ts: nowSec()});
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    await ctx.answerCallbackQuery("Заявка отправлена");
    await ctx.reply(`Заявка #${result.applicationId} отправлена заказчику.`);
    const owner = (await sql.all<{tg_id:number}>("SELECT a.tg_id FROM market_lots l JOIN accounts a ON a.id=l.author_id WHERE l.id=?", lotId))[0];
    if (owner?.tg_id) await bot.api.sendMessage(owner.tg_id, `Новая заявка #${result.applicationId} на рыночное задание #${lotId}.`);
  });

  bot.on(["message:photo", "message:video"], async (ctx) => {
    const from=ctx.from;if(!from)return;const state=await wizGet(from.id);if(!state||state.kind!=="market_delivery")return;
    const acc=await findByTgId(sql,from.id);if(!acc)return;const fileId="photo" in ctx.message?ctx.message.photo?.at(-1)?.file_id:"video" in ctx.message?ctx.message.video.file_id:null;
    const orderId=Number(state.data.orderId);const result=await deliverMarketOrder(sql,{orderId,sellerId:acc.id,proofFileId:fileId??null,ts:nowSec()});if(!result.ok)return ctx.reply(result.reason);
    await wizDrop(from.id);const order=(await sql.all<{buyer_tg:number|null}>("SELECT a.tg_id buyer_tg FROM market_orders o JOIN accounts a ON a.id=o.buyer_id WHERE o.id=?",orderId))[0];if(order?.buyer_tg)await bot.api.sendMessage(order.buyer_tg,`Исполнитель отправил медиа по заказу #${orderId}. Подтвердите /confirm ${orderId} или создайте /dispute ${orderId} причина`);return ctx.reply(`Медиа-доказательство по заказу #${orderId} отправлено.`);
  });
  bot.command("deliver", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null; if (!acc) return ctx.reply("Сначала /start");
    const [idRaw, ...commentParts] = (ctx.match?.toString() ?? "").trim().split(/\s+/); const orderId = Number(idRaw);
    if (!Number.isInteger(orderId)) return ctx.reply("Формат: /deliver НОМЕР_ЗАКАЗА [комментарий]");
    if (!commentParts.length) { await wizPut(ctx.from!.id,{kind:"market_delivery",step:0,data:{orderId:String(orderId)}}); return ctx.reply("Пришлите фото или видео выполненной работы, либо отправьте /deliver НОМЕР_ЗАКАЗА комментарий."); }
    const result = await deliverMarketOrder(sql,{orderId,sellerId:acc.id,proofFileId:null,ts:nowSec()});
    if (!result.ok) return ctx.reply(result.reason);
    const order = (await sql.all<{buyer_tg:number|null;lot_id:number}>("SELECT b.tg_id buyer_tg,o.lot_id FROM market_orders o JOIN accounts b ON b.id=o.buyer_id WHERE o.id=?",orderId))[0];
    const comment=commentParts.join(" "); if(comment && order) await addMarketMessage(sql,{lotId:order.lot_id,orderId,senderId:acc.id,kind:"text",body:comment,fileId:null,ts:nowSec()});
    if(order?.buyer_tg) await bot.api.sendMessage(order.buyer_tg,`Исполнитель отправил работу по заказу #${orderId}. Подтвердите: /confirm ${orderId} или откройте спор: /dispute ${orderId} причина`);
    return ctx.reply(`Работа по заказу #${orderId} отправлена.`);
  });
  bot.command("confirm", async (ctx) => {
    const acc=ctx.from?await findByTgId(sql,ctx.from.id):null;if(!acc)return ctx.reply("Сначала /start");const id=Number((ctx.match?.toString()??"").trim());if(!Number.isInteger(id))return ctx.reply("Формат: /confirm НОМЕР_ЗАКАЗА");
    const result=await confirmMarketOrder(sql,{orderId:id,buyerId:acc.id,ts:nowSec()});if(!result.ok)return ctx.reply(result.reason);return ctx.reply(`Заказ завершён. Исполнителю перечислено ${fmt(result.amount)} витов.`);
  });
  bot.command("dispute", async (ctx) => {
    const acc=ctx.from?await findByTgId(sql,ctx.from.id):null;if(!acc)return ctx.reply("Сначала /start");const [idRaw,...reasonParts]=(ctx.match?.toString()??"").trim().split(/\s+/);const id=Number(idRaw);const reason=reasonParts.join(" ");if(!Number.isInteger(id)||!reason)return ctx.reply("Формат: /dispute НОМЕР_ЗАКАЗА причина");
    const result=await disputeMarketOrder(sql,{orderId:id,accountId:acc.id,reason,ts:nowSec()});if(!result.ok)return ctx.reply(result.reason);await notifyAdmins(`Спор рынка по заказу #${id}: ${reason}`);return ctx.reply(`Спор по заказу #${id} передан модераторам.`);
  });
  bot.command("rate", async (ctx) => {
    const acc=ctx.from?await findByTgId(sql,ctx.from.id):null;if(!acc)return ctx.reply("Сначала /start");const [idRaw,scoreRaw,...commentParts]=(ctx.match?.toString()??"").trim().split(/\s+/);const id=Number(idRaw),score=Number(scoreRaw);if(!Number.isInteger(id)||!Number.isInteger(score))return ctx.reply("Формат: /rate НОМЕР_ЗАКАЗА 1-5 [комментарий]");
    const result=await rateOrder(sql,{orderId:id,raterId:acc.id,score,comment:commentParts.join(" ")||null,ts:nowSec()});return ctx.reply(result.ok?"Оценка сохранена.":result.reason);
  });

  bot.command("market_new", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null; if (!acc) return ctx.reply("Сначала /start");
    await wizPut(ctx.from!.id, { kind: "market_new", step: 0, data: {} }); await ctx.reply("Название задания:");
  });

  bot.command("profile", async (ctx) => {
    const account = ctx.from ? await findByTgId(sql, ctx.from.id) : null; if (!account) return ctx.reply("Сначала /start");
    const login=(ctx.match?.toString()??"").trim();const target=login?await findByLogin(sql,login):account;if(!target)return ctx.reply("Участник не найден.");
    const p=await getProfile(sql,target.id);return ctx.reply(`Профиль
Логин: ${p.login}
Ник: ${p.nick??"—"}
Школьная репутация: ${p.school_reputation.average==null?"нет оценок":p.school_reputation.average.toFixed(2)} (${p.school_reputation.count})
Репутация заказов: ${p.order_reputation.average==null?"нет оценок":p.order_reputation.average.toFixed(2)} (${p.order_reputation.count})
Выполнено заказов: ${p.completed_orders}`);
  });

  bot.command("admin", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.reply("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.reply((e as Error).message); }
    const kb = new InlineKeyboard()
      .text("Жалобы", "admin_queue:reports").text("Заявки заданий", "admin_queue:task_submissions").row()
      .text("Модерация рынка", "admin_queue:market_lots").text("Заявки рынка", "admin_queue:market_apps").row()
      .text("Споры рынка", "admin_queue:market_disputes").text("Начисления", "admin_queue:rewards");
    await ctx.reply("Административные очереди:", { reply_markup: kb });
  });

  bot.callbackQuery(/^admin_queue:(reports|task_submissions|market_lots|market_apps|market_disputes|rewards)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    const kind = ctx.match[1];
    let text = "Очередь пуста";
    if (kind === "reports") { const rows = await listReports(sql, "new"); text = rows.map((r) => `${r.number} [${r.tag}] ${r.text ?? ""}`).join("\n") || text; }
    if (kind === "task_submissions") { const rows = await pendingSubmissions(sql); text = rows.map((r) => `Заявка #${r.id}: ${r.title} (${r.account_id})`).join("\n") || text; }
    if (kind === "rewards") { const rows = await pendingTaskRewards(sql); text = rows.map((r) => `Начисление #${r.submission_id}: ${r.title}, ${fmt(r.price)}`).join("\n") || text; }
    const kb = new InlineKeyboard();
    if (kind === "market_lots") { const rows = await sql.all<{id:number;title:string;price:number}>("SELECT id,title,price FROM market_lots WHERE moderation_status='pending' ORDER BY id LIMIT 100"); text = rows.map((r) => { kb.text(`Одобрить #${r.id}`, `market_mod:${r.id}:yes`).text(`Отклонить #${r.id}`, `market_mod:${r.id}:no`).row(); return `Объявление #${r.id}: ${r.title}, ${fmt(r.price)}`; }).join("\n") || text; }
    if (kind === "market_apps") { const rows = await sql.all<{id:number;title:string;applicant_login:string}>("SELECT a.id,l.title,p.login applicant_login FROM market_applications a JOIN market_lots l ON l.id=a.lot_id JOIN accounts p ON p.id=a.applicant_id WHERE a.status='pending' ORDER BY a.id LIMIT 100"); text = rows.map((r) => { kb.text(`Профиль ${r.applicant_login}`, `market_prof:${r.applicant_login}`).text(`Разрешить #${r.id}`, `market_allow:${r.id}`).text(`Отклонить #${r.id}`, `market_reject:${r.id}`).row(); return `Заявка #${r.id}: ${r.title}, ${r.applicant_login}`; }).join("\n") || text; }
    if (kind === "market_disputes") { const rows = await sql.all<{id:number;title:string;reason:string|null}>("SELECT o.id,l.title,o.dispute_reason reason FROM market_orders o JOIN market_lots l ON l.id=o.lot_id WHERE o.status='disputed' ORDER BY o.id LIMIT 100"); text = rows.map((r) => { kb.text(`Заказчик #${r.id}`, `market_resolve:${r.id}:buyer`).text(`Исполнитель #${r.id}`, `market_resolve:${r.id}:seller`).row(); return `Спор #${r.id}: ${r.title} — ${r.reason ?? ""}`; }).join("\n") || text; }
    await ctx.answerCallbackQuery(); await ctx.reply(text, kb.inline_keyboard.length ? {reply_markup: kb} : undefined);
  });

  bot.callbackQuery(/^market_mod:(\d+):(yes|no)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch(e) { return ctx.answerCallbackQuery((e as Error).message); }
    const approve = ctx.match[2] === "yes";
    const reason = approve ? null : "Не соответствует требованиям";
    const result = await moderateMarketLot(sql, {lotId: Number(ctx.match[1]), moderatorId: acc.id, approve, reason, ts: nowSec()});
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    await ctx.answerCallbackQuery(approve ? "Объявление опубликовано" : "Объявление отклонено");
  });

  bot.callbackQuery(/^market_prof:(.+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const user = await findByLogin(sql, ctx.match[1] ?? ""); if (!user) return ctx.answerCallbackQuery("Профиль не найден");
    const stats = (await sql.all<{orders:number;score:number|null}>("SELECT COUNT(DISTINCT o.id) orders,AVG(r.score) score FROM market_orders o LEFT JOIN market_ratings r ON r.target_id=o.seller_id AND r.kind='orders' WHERE o.seller_id=? AND o.status='released'", user.id))[0];
    await ctx.answerCallbackQuery(); await ctx.reply(`Исполнитель ${user.nick ?? user.login}\nЗаказов: ${stats?.orders ?? 0}\nРепутация: ${stats?.score == null ? "нет оценок" : Number(stats.score).toFixed(2)}`);
  });

  bot.callbackQuery(/^market_allow:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const result = await approveMarketApplication(sql,{applicationId:Number(ctx.match[1]),authorId:acc.id,feePercent:5,ts:nowSec()});
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    await ctx.answerCallbackQuery("Разрешено, сумма удержана; заказ открыт"); await ctx.reply(`Заказ #${result.orderId} создан, комиссия рынка 5%, средства удержаны.`);
  });

  bot.callbackQuery(/^market_reject:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const result = await rejectMarketApplication(sql,{applicationId:Number(ctx.match[1]),authorId:acc.id,reason:"Заказчик отклонил заявку",ts:nowSec()});
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    await ctx.answerCallbackQuery("Заявка отклонена");
  });

  bot.callbackQuery(/^market_resolve:(\d+):(buyer|seller)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id); if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch(e) { return ctx.answerCallbackQuery((e as Error).message); }
    const result = await resolveMarketDispute(sql,{orderId:Number(ctx.match[1]),moderatorId:acc.id,winner:ctx.match[2] as "buyer"|"seller",ts:nowSec()});
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    await ctx.answerCallbackQuery("Спор разрешён");
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(
      [
        "/start — регистрация",
        "/me — логин, роль, баланс",
        "/balance — баланс",
        "/send ЛОГИН СУММА — перевод",
        "/history — последние операции",
        "/promo КОД — активация кода",
        "/tasks — задания",
        "/market — рынок заданий",
        "/market_new — выложить задание на рынок",
        "/deliver НОМЕР [комментарий] — отправить работу",
        "/confirm НОМЕР — подтвердить заказ",
        "/dispute НОМЕР причина — открыть спор",
        "/rate НОМЕР 1-5 [текст] — оценить заказ",
        "/profile — профиль и репутация",
        "/task — создать задание / очередь заданий для owner/admin",
        "/queue — очередь рассмотрения",
        "/report — обращение в администрацию",
        "/myreports — мои обращения и ответы",
        "/delme — удалить аккаунт",
      ].join("\n"),
    );
  });

  bot.command("delme", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.reply("Сначала /start");
    const burn = await systemAccountId(sql, "burn");
    const burned = await deleteAccount(sql, acc.id, burn, { burnOnDelete: settings.burnOnDelete }, nowSec());
    await audit(sql, nowSec(), acc.id, "delete_account", acc.id, `burned=${burned}`);
    await ctx.reply(`Аккаунт удалён. Остаток ${fmt(burned)} сгорел. Строки журнала истории системы сохранены обезличенно.`);
  });

  // --- административные ---

  bot.command("repair", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc || !canRepair(acc)) return ctx.reply("недостаточно прав");
    const arg = (ctx.match?.toString() ?? "").trim().toLowerCase();
    const on = arg === "on";
    const off = arg === "off";
    if (!on && !off) return ctx.reply("Формат: /repair on | /repair off");
    await setFlag(flags, "readonly", on, settings.repairTimeoutMinutes);
    await audit(sql, nowSec(), acc.id, on ? "repair_on" : "repair_off", null, null);
    await ctx.reply(on ? `Аварийный режим включён. Автоснятие через ${settings.repairTimeoutMinutes} мин.` : "Аварийный режим выключен");
  });

  bot.command("flags", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc || acc.role !== "owner") return ctx.reply("недостаточно прав");
    const f = await allFlags(flags);
    await ctx.reply(Object.entries(f).filter(([, v]) => v).map(([k]) => `${k}: выключен`).join("\n") || "все модули работают");
  });

  bot.command("flag", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc || acc.role !== "owner") return ctx.reply("недостаточно прав");
    const parts = (ctx.match?.toString() ?? "").trim().split(/\s+/);
    const name = parts[0] as never;
    const on = parts[1] === "on";
    if (!parts[0] || (parts[1] !== "on" && parts[1] !== "off")) return ctx.reply("Формат: /flag transfers on|off");
    await setFlag(flags, name, on, settings.repairTimeoutMinutes);
    await audit(sql, nowSec(), acc.id, "flag_change", null, `${parts[0]}=${parts[1]}`);
    await ctx.reply(`модуль ${parts[0]}: ${on ? "выключен" : "включён"}`);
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
    if (!target || !Number.isInteger(amount) || amount <= 0 || !reason) return ctx.reply("Формат: /grant ЛОГИН СУММА причина");
    const r = await accrue(sql, caps(settings), { toId: target.id, amount, kind: "accrual", reason, ref: null, actorId: acc.id, opId: `grant:${acc.id}:${target.id}:${amount}:${nowSec()}` }, nowSec());
    await ctx.reply(r.ok ? `начислено ${fmt(amount)} → ${target.login}` : `отказ: ${r.reason}`);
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
    if (!target || !Number.isInteger(amount) || amount === 0 || !reason) return ctx.reply("Формат: /correct ЛОГИН СУММА(+-) причина");
    const r = await correct(sql, caps(settings), { accountId: target.id, amount, reason, actorId: acc.id, opId: `corr:${acc.id}:${target.id}:${amount}:${nowSec()}` }, nowSec());
    await ctx.reply(r.ok ? `корректировка применена` : `отказ: ${r.reason}`);
  });

  bot.command("testgrant", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!canUseTestGrant(acc, deps.testMode)) return ctx.reply("команда доступна только владельцу тестового бота");
    const amount = Number((ctx.match?.toString() ?? "").trim());
    if (!Number.isInteger(amount) || amount <= 0) return ctx.reply("Формат: /testgrant СУММА");
    const ts = nowSec();
    await testGrant(sql, { toId: acc!.id, amount, actorId: acc!.id, opId: `testgrant:${acc!.id}:${amount}:${ts}` }, ts);
    await ctx.reply(`Тестово начислено ${fmt(amount)}. Баланс: ${fmt(await balanceOf(sql, acc!.id))}`);
  });

  bot.command("code", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try { assertModerator(acc); } catch (e) { return ctx.reply((e as Error).message); }
    const parts = (ctx.match?.toString() ?? "").trim().split(/\s+/);
    if (parts[0] !== "new") {
      const rows = await listCodes(sql, acc.id);
      return ctx.reply(rows.map((c) => `${c.code} ${c.kind} ${fmt(c.value)} ${c.used_count}/${c.max_activations}`).join("\n") || "кодов нет");
    }
    const kind = parts[1] as "qr" | "promo";
    const value = Number(parts[2]);
    const maxAct = Number(parts[3]);
    const hours = Number(parts[4]);
    const label = parts.slice(5).join(" ") || null;
    if ((kind !== "qr" && kind !== "promo") || !Number.isInteger(value) || value <= 0 || !Number.isInteger(maxAct) || maxAct <= 0 || !Number.isFinite(hours) || hours <= 0) {
      return ctx.reply("Формат: /code new qr|promo СУММА АКТИВАЦИЙ ЧАСЫ подпись");
    }
    const row = await createCode(sql, deps.rand, { kind, value, maxActivations: maxAct, hours, label, createdBy: acc.id }, nowSec());
    const link = kind === "qr" ? `https://t.me/ViTuCoin_bot?start=${row.code}` : row.code;
    await ctx.reply(`код ${row.code}\nссылка: ${link}\n${fmt(row.value)}, активаций: ${row.max_activations}, живёт ${hours} ч`);
  });

  bot.command("codes", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc || (acc.role !== "admin" && acc.role !== "owner")) return ctx.reply("недостаточно прав");
    const rows = await listCodes(sql, null);
    if (!rows.length) return ctx.reply("кодов нет");
    const lines: string[] = [];
    for (const c of rows.slice(0, 20)) {
      const acts = await codeActivations(sql, c.id);
      lines.push(`${c.code} ${c.kind} ${fmt(c.value)} ${c.used_count}/${c.max_activations} активаций: ${acts.length}`);
    }
    await ctx.reply(lines.join("\n"));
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
      await ctx.reply("Чтобы создать задание: отправьте /task new. Для очереди заявок: /task.");
      const subs = await pendingSubmissions(sql);
      const queue = await pendingTaskRewards(sql);
      const lines = [
        ...subs.map((s) => `заявка #${s.id}: задание #${s.task_id} «${s.title}», участник ${s.account_id}; доказательство: ${s.proof_file_id ? `фото file_id ${s.proof_file_id}` : (s.comment ?? "—")}`),
        ...queue.map((r) => `одобрена #${r.submission_id}: «${r.title}» · ${fmt(r.price)} (начисление owner)`),
      ];
      const kb = new InlineKeyboard();
      for (const s of subs) kb.text(`Одобрить #${s.id}`, `task:approve:${s.id}`).text(`Отклонить #${s.id}`, `task:reject:${s.id}`).row();
      for (const r of queue) kb.text(`Начислить #${r.submission_id}`, `task:grant:${r.submission_id}`).row();
      return ctx.reply(lines.join("\n") || "очередь пуста", kb.inline_keyboard.length ? { reply_markup: kb } : undefined);
    }
    await wizPut(ctx.from!.id, { kind: "task", step: 0, data: {} });
    return ctx.reply("Название задания:");
  });

  bot.callbackQuery(/^task:approve:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc || (acc.role !== "admin" && acc.role !== "owner")) return ctx.answerCallbackQuery("недостаточно прав");
    const submissionId = Number(ctx.match[1]);
    const result = await reviewSubmission(sql, caps(settings), { submissionId, approve: true, rejectReason: null, reviewerId: acc.id, opId: `review:${submissionId}:${acc.id}` }, nowSec());
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const rows = await sql.all<{ tg_id: number | null; title: string; price: number }>("SELECT a.tg_id, t.title, t.price FROM task_submissions s JOIN accounts a ON a.id = s.account_id JOIN tasks t ON t.id = s.task_id WHERE s.id = ?", submissionId);
    const message = `Заявка #${submissionId} одобрена. Начисление ${fmt(rows[0]!.price)} должен провести owner.`;
    const owners = await sql.all<{ tg_id: number }>("SELECT tg_id FROM accounts WHERE role = 'owner' AND deleted_at IS NULL AND tg_id IS NOT NULL");
    await ctx.answerCallbackQuery("Одобрено; начисление ждёт owner");
    await ctx.reply(message);
    for (const owner of owners) await bot.api.sendMessage(owner.tg_id, message);
    if (rows[0]?.tg_id) await bot.api.sendMessage(rows[0].tg_id, `Выполнение задания «${rows[0].title}» одобрено. Начисление награды отправлено владельцу на проведение.`);
  });

  bot.callbackQuery(/^task:reject:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc || (acc.role !== "admin" && acc.role !== "owner")) return ctx.answerCallbackQuery("недостаточно прав");
    const submissionId = Number(ctx.match[1]);
    const rows = await sql.all("SELECT id FROM task_submissions WHERE id = ? AND status = 'pending'", submissionId);
    if (!rows.length) return ctx.answerCallbackQuery("заявка уже разобрана или не найдена");
    await wizPut(ctx.from.id, { kind: "task_review", step: 0, data: { submissionId: String(submissionId) } });
    await ctx.answerCallbackQuery();
    await ctx.reply(`Укажите причину отклонения заявки #${submissionId}.`);
  });

  bot.callbackQuery(/^task:grant:(\d+)$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc || acc.role !== "owner") return ctx.answerCallbackQuery("начислять может только owner");
    const submissionId = Number(ctx.match[1]);
    const result = await grantApprovedTaskReward(sql, caps(settings), { submissionId, ownerId: acc.id, opId: `task-reward:${submissionId}:owner:${acc.id}` }, nowSec());
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const rows = await sql.all<{ tg_id: number | null; title: string }>("SELECT a.tg_id, t.title FROM task_submissions s JOIN accounts a ON a.id = s.account_id JOIN tasks t ON t.id = s.task_id WHERE s.id = ?", submissionId);
    await ctx.answerCallbackQuery("Награда начислена");
    if (rows[0]?.tg_id) await bot.api.sendMessage(rows[0].tg_id, `За задание «${rows[0].title}» начислено ${fmt(result.amount)}. Баланс: ${fmt(await balanceOf(sql, result.accountId))}`);
    await ctx.reply(`Начислено ${fmt(result.amount)} по заявке #${submissionId}.`);
  });

  bot.command("queue", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try {
      assertModerator(acc);
    } catch (e) {
      return ctx.reply((e as Error).message);
    }
    const subs = await pendingSubmissions(sql);
    const queue = await pendingTaskRewards(sql);
    const reps = await listReports(sql, "new");
    const lines = [
      ...subs.map((s) => `заявка #${s.id}: задание #${s.task_id} «${s.title}», участник ${s.account_id}`),
      ...queue.map((r) => `одобрена #${r.submission_id}: «${r.title}» · ${fmt(r.price)} (начисление owner)`),
      ...reps.map((r) => `жалоба ${r.number} [${r.tag}]: ${r.text ?? ""}`),
    ];
    const kb = new InlineKeyboard();
    for (const s of subs) kb.text(`Одобрить #${s.id}`, `task:approve:${s.id}`).text(`Отклонить #${s.id}`, `task:reject:${s.id}`).row();
    for (const r of queue) kb.text(`Начислить #${r.submission_id}`, `task:grant:${r.submission_id}`).row();
    await ctx.reply(lines.join("\n") || "очередь пуста", kb.inline_keyboard.length ? { reply_markup: kb } : undefined);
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
    if (!target || !["owner", "admin", "user"].includes(role ?? "")) return ctx.reply("Формат: /role ЛОГИН owner|admin|user [duty]");
    await setRole(sql, acc.id, target.id, role!, duty, nowSec());
    await ctx.reply(`роль ${target.login}: ${role}${duty ? " + дежурный" : ""}`);
  });

  bot.command("freeze", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return;
    try {
      assertModerator(acc);
    } catch (e) {
      return ctx.reply((e as Error).message);
    }
    const login = (ctx.match?.toString() ?? "").trim();
    const target = await findByLogin(sql, login);
    if (!target) return ctx.reply("Формат: /freeze ЛОГИН");
    if (target.frozen_at !== null) {
      await unfreeze(sql, acc.id, target.id, nowSec());
      return ctx.reply(`${target.login} разморожен`);
    }
    await freeze(sql, acc.id, target.id, "заморозка модератором", nowSec());
    await ctx.reply(`${target.login} заморожен`);
  });

  bot.command("stats", async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc || acc.role !== "owner") return ctx.reply("недостаточно прав");
    const emitted = (await sql.all<{ t: number }>("SELECT COALESCE(SUM(amount),0) AS t FROM ledger WHERE kind IN ('accrual','bonus')"))[0]!.t;
    const burned = (await sql.all<{ t: number }>("SELECT COALESCE(SUM(amount),0) AS t FROM ledger WHERE kind = 'burn'"))[0]!.t;
    const users = (await sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM accounts WHERE kind = 'user' AND deleted_at IS NULL"))[0]!.n;
    const treasury = await balanceOf(sql, await systemAccountId(sql, "treasury"));
    await ctx.reply(`участников: ${users}\nэмиссия: ${fmt(emitted)}\nсожжено: ${fmt(burned)}\nказна: ${fmt(treasury)}`);
  });

  // --- мастера (пошаговые) ---

  bot.on("message:text", async (ctx, next) => {
    const from = ctx.from;
    if (!from) return next();
    const st = await wizGet(from.id);
    if (!st) return next();
    if (st.kind === "task_apply") {
      const acc=await findByTgId(sql,from.id); if(!acc)return;
      const photo="photo" in ctx.message?ctx.message.photo:undefined;
      const file=photo?.at(-1)?.file_id??null;
      const comment="text" in ctx.message&&typeof ctx.message.text==="string"?ctx.message.text.trim():null;
      const taskId=Number(st.data.taskId);const result=await submitTask(sql,{taskId,accountId:acc.id,proofFileId:file,comment:comment==="-"?null:comment},nowSec());
      if(!result.ok)return ctx.reply(result.reason);await wizDrop(from.id);const task=(await sql.all<{title:string}>("SELECT title FROM tasks WHERE id=?",taskId))[0]!;await ctx.reply(`Отклик отправлен на рассмотрение. Номер заявки #${result.submissionId}.`);const admins=await sql.all<{tg_id:number}>("SELECT tg_id FROM accounts WHERE role IN ('owner','admin') AND deleted_at IS NULL AND tg_id IS NOT NULL");for(const admin of admins)await bot.api.sendMessage(admin.tg_id,`Новая заявка #${result.submissionId} на задание «${task.title}». Очередь: /queue`);return;
    }
    if (!("text" in ctx.message) || typeof ctx.message.text !== "string") return next();
    const text = ctx.message.text.trim();


    if (st.kind === "send") {
      if (st.step === 0) {
        await wizPut(from.id, { kind: "send", step: 1, data: { login: text } });
        return ctx.reply("Сумма:");
      }
      const acc = await findByTgId(sql, from.id);
      if (!acc) return;
      await wizDrop(from.id);
      await doTransfer(deps, ctx, acc, st.data.login!, Number(text));
      return;
    }

    if (st.kind === "market_new") {
      const acc = await findByTgId(sql, from.id); if (!acc) return;
      if (st.step === 0) { st.data.title = text; st.step = 1; await wizPut(from.id, st); return ctx.reply("Описание задания:"); }
      if (st.step === 1) { st.data.description = text; st.step = 2; await wizPut(from.id, st); return ctx.reply("Цена в витах:"); }
      const price = Number(text); if (!Number.isInteger(price) || price <= 0) return ctx.reply("Цена должна быть целым положительным числом.");
      await wizDrop(from.id);
      const lot = await createMarketLot(sql, {authorId: acc.id, title: st.data.title ?? "", description: st.data.description ?? "", price, proofRequired: false, ts: nowSec()});
      await notifyAdmins(`Новое рыночное объявление #${lot.id} отправлено на модерацию.`);
      return ctx.reply(`Задание #${lot.id} отправлено на обязательную модерацию.`);
    }

    if (st.kind === "report") {
      const acc = await findByTgId(sql, from.id);
      if (!acc) return;
      await wizDrop(from.id);
    const rep = await createReport(sql, { accountId: acc.id, tag: st.data.tag!, text, refKind: null, refId: null }, nowSec());
    await notifyAdmins(`Новая жалоба ${rep.tag} #${rep.number}`);
    return ctx.reply(reportAcceptedText(rep.number), { reply_markup: new InlineKeyboard().text("Мои жалобы", "myrep:0") });
    }

    if (st.kind === "report_answer") {
      const admin = await findByTgId(sql, from.id);
      if (!admin) return;
      await wizDrop(from.id);
      const rep = await answerReport(sql, { reportId: Number(st.data.reportId), answer: text, byId: admin.id }, nowSec());
      const author = (await sql.all<{ tg_id: number }>("SELECT a.tg_id FROM reports r JOIN accounts a ON a.id = r.account_id WHERE r.id = ?", rep.id))[0];
      if (author?.tg_id) await bot.api.sendMessage(author.tg_id, `Ответ по жалобе #${rep.number}: ${text}`);
      return ctx.reply(`Ответ по жалобе #${rep.number} отправлен.`);
    }

    if (st.kind === "task") {
      const d = st.data;
      const acc = await findByTgId(sql, from.id);
      if (!acc || (acc.role !== "owner" && acc.role !== "admin")) return ctx.reply("недостаточно прав");
      if (st.step === 0) {
        d.title = text;
        await wizPut(from.id, { kind: "task", step: 1, data: d });
        return ctx.reply("Описание задания:");
      }
      if (st.step === 1) {
        d.description = text === "-" ? "" : text;
        await wizPut(from.id, { kind: "task", step: 2, data: d });
        return ctx.reply("Цена в витах:");
      }
      if (st.step === 2) {
        d.price = text;
        await wizPut(from.id, { kind: "task", step: 3, data: d });
        return ctx.reply("Категория: small / medium / large");
      }
      if (st.step === 3) {
        d.category = text;
        await wizPut(from.id, { kind: "task", step: 4, data: d });
        return ctx.reply("Подтверждение: none / optional / required");
      }
      if (st.step === 4) {
        d.proof = text;
        await wizPut(from.id, { kind: "task", step: 5, data: d });
        return ctx.reply("Число мест (число или «-» без ограничения):");
      }
      await wizDrop(from.id);
      const ranges = { small: settings.taskPriceSmall, medium: settings.taskPriceMedium, large: settings.taskPriceLarge };
      try {
        const t = await createTask(sql, ranges, {
          title: d.title!, description: d.description || null, price: Number(d.price),
          category: d.category as never, proof: d.proof as never,
          slots: text === "-" ? null : Number(text), expiresAt: null, createdBy: acc.id,
        }, nowSec());
        return ctx.reply(`Задание #${t.id} создано: ${t.title}, ${fmt(t.price)}`);
      } catch (e) {
        return ctx.reply(`Не удалось создать задание: ${(e as Error).message}`);
      }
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
    return void (await ctx.reply("Переводы временно отключены: идут технические работы, ваши виты на месте"));
  }
  const target = await findByLogin(sql, login);
  if (!target || target.deleted_at !== null) return void (await ctx.reply("Получатель не найден по логину"));
  try {
    assertActive(target);
  } catch (e) {
    return void (await ctx.reply((e as Error).message));
  }
  if (!Number.isInteger(amount) || amount < settings.transferMin) return void (await ctx.reply(`Сумма — целое число не меньше ${settings.transferMin}`));

  const ts = nowSec();
  const rate = await checkTransferRate(flags, settings, acc.id, target.id, ts);
  if (!rate.ok) return void (await ctx.reply(rate.reason));

  const opId = `tr:${acc.id}:${target.id}:${amount}:${ts}:${Math.floor(Math.random() * 1e9)}`;
  try {
    await transfer(sql, { fromId: acc.id, toId: target.id, amount }, opId, ts, deps.botToken ? telegramCreditNotifier(sql, deps.botToken) : undefined);
  } catch (e) {
    if (e instanceof DomainError) return void (await ctx.reply(e.message));
    if (/insufficient funds/.test(String((e as Error).message ?? e))) return void (await ctx.reply("Недостаточно витов"));
    throw e;
  }
  await registerTransfer(flags, settings, acc.id, target.id, ts);
  await ctx.reply(`Переведено ${fmt(amount)} → ${target.login}. Остаток: ${fmt(await balanceOf(sql, acc.id))}`);
}
