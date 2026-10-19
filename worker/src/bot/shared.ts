import { InlineKeyboard, type Bot, type Context } from "grammy";
import type { AccountRow, Sql } from "../types";
import { DomainError } from "../types";
import type { FlagStore, WizardState, WizardStore } from "../flags";
import { isModuleOn } from "../flags";
import type { Settings } from "../settings";
import { nowSec } from "../time";
import { assertActive } from "../domain/roles";
import { balanceOf, ensureConfiguredOwner, findByLogin, findByTgId, register } from "../domain/accounts";
import { transfer } from "../domain/money";
import { checkTransferRate, registerTransfer } from "../ratelimit";
import { telegramCreditNotifier } from "../notifications";
import { fmtAmount } from "../format";
import type { Deps } from "./handlers";

export const caps = (s: Settings) => ({ capMonth: s.capMonth, capDay: s.capDay, capSeason: s.capSeason });

export const fmt = fmtAmount;

/** F-022: единый текст рубильника рынка — пользовательские денежные операции рынка останавливаются. */
export const MARKET_OFF_TEXT = "Рынок временно отключён: идут технические работы";

/** Навигация из приветствия: экраны заменяют текущее сообщение и имеют «Назад» в /start. */
export const navKb = (kb: InlineKeyboard): InlineKeyboard => {
  kb.row();
  kb.text("Назад", "nav_start");
  return kb;
};

export interface MoPages { inc: number; ord: number; out: number; sub: number }
export const moPages = (raw?: string): MoPages => {
  const [inc = 0, ord = 0, out = 0, sub = 0] = (raw ?? "").split(":").map(Number);
  const norm = (n: number) => (Number.isInteger(n) && n > 0 ? n : 0);
  return { inc: norm(inc), ord: norm(ord), out: norm(out), sub: norm(sub) };
};
export const moData = (p: MoPages) => `mo:${p.inc}:${p.ord}:${p.out}:${p.sub}`;

/** Источник кнопки: очередь админа или экран /myorders. После действия обновляем его на месте. */
export type SourceRef = { kind: "queue"; queue: string; page: number } | { kind: "orders"; pages: MoPages } | null;

export function parseSource(raw: string | undefined): SourceRef {
  if (!raw) return null;
  const q = raw.match(/^q:([a-z_]+):(\d+)$/);
  if (q) return { kind: "queue", queue: q[1]!, page: Number(q[2]) };
  const m = raw.match(/^mo:(\d+):(\d+):(\d+):(\d+)$/);
  if (m) return { kind: "orders", pages: moPages(raw.slice(3)) };
  return null;
}

export async function ensureUser(deps: Deps, tgId: number, nick: string | null, tgUsername: string | null): Promise<AccountRow> {
  const existing = await findByTgId(deps.sql, tgId);
  if (existing) return assertActive(await ensureConfiguredOwner(deps.sql, existing, nowSec()));
  if (!(await isModuleOn(deps.flags, "signup"))) throw new DomainError("Регистрация временно закрыта: идут технические работы");
  return register(deps.sql, deps.settings, deps.rand, { tgId, nick, tgUsername }, nowSec());
}

export async function doTransfer(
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

/**
 * Представления, которые нужны общему refreshSource, но живут в своих модулях
 * (myOrdersView — market-ui, queueView — admin-ui). Модули заполняют holder при
 * регистрации, чтобы не создавать циклических импортов.
 */
export interface SharedViews {
  myOrdersView?(acc: AccountRow, p: MoPages): Promise<{ text: string; kb: InlineKeyboard }>;
  queueView?(kind: string, page: number): Promise<{ text: string; kb: InlineKeyboard }>;
}

export interface SharedCtx {
  bot: Bot;
  deps: Deps;
  sql: Sql;
  flags: FlagStore;
  settings: Settings;
  /** Держатель представлений: заполняется модулями при регистрации. */
  views: SharedViews;
  wizGet(chatId: number): Promise<WizardState | null>;
  wizPut(chatId: number, st: WizardState): Promise<void>;
  wizDrop(chatId: number): Promise<void>;
  /** Отправить сообщение участнику напрямую; ошибка отправки не должна ронять обработчик. */
  notifyTg(tgId: number | null | undefined, text: string, kb?: InlineKeyboard): Promise<void>;
  notifyAdmins(text: string, kb?: InlineKeyboard): Promise<void>;
  loginMap(ids: number[]): Promise<Map<number, string>>;
  refreshSource(ctx: Context, source: SourceRef): Promise<void>;
  replyOrRefresh(ctx: Context, source: SourceRef, text: string): Promise<void>;
}

export function createShared(bot: Bot, deps: Deps, wizards: WizardStore): SharedCtx {
  const { sql, flags, settings } = deps;
  const wizGet = (chatId: number) => wizards.get(chatId);
  const wizPut = (chatId: number, st: WizardState) => wizards.put(chatId, st, 900);
  const wizDrop = (chatId: number) => wizards.delete(chatId);

  const views: SharedViews = {};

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

  /** Обновить сообщение-источник свежим состоянием очереди или /myorders. Ошибки правки не роняют действие. */
  async function refreshSource(ctx: Context, source: SourceRef): Promise<void> {
    if (!source) return;
    try {
      if (source.kind === "queue") {
        const { text, kb } = await views.queueView!(source.queue, source.page);
        await ctx.editMessageText(text, { reply_markup: kb });
      } else {
        if (!ctx.from) return;
        const acc = await findByTgId(sql, ctx.from.id);
        if (!acc) return;
        const { text, kb } = await views.myOrdersView!(acc, source.pages);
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

  return {
    bot,
    deps,
    sql,
    flags,
    settings,
    views,
    wizGet,
    wizPut,
    wizDrop,
    notifyTg,
    notifyAdmins,
    loginMap,
    refreshSource,
    replyOrRefresh,
  };
}
