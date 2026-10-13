import { Bot, webhookCallback } from "grammy";
import type { Env } from "./types";
import { d1Sql } from "./types";
import { nowSec } from "./time";
import { loadSettings } from "./settings";
import { kvFlagStore, kvWizardStore } from "./flags";
import { secureRand } from "./logins";
import { ensureSystemAccounts } from "./domain/accounts";
import { registerHandlers } from "./bot/handlers";
import { buildApi } from "./api";
import { claimUpdate } from "./domain/ops";
import { audit } from "./audit";

function makeBot(env: Env) {
  const bot = new Bot(env.BOT_TOKEN);
  // Пользователь мог заблокировать бота или удалить чат: ошибка отправки
  // не должна ронять вебхук в 500, иначе Telegram будет повторять апдейт.
  bot.catch((err) => {
    const e = err.error;
    const msg = e instanceof Error ? e.message : String(e).slice(0, 300);
    console.error("bot error:", msg);
  });
  return bot;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const sql = d1Sql(env.DB);
    const flags = kvFlagStore(env.KV);
    const settings = await loadSettings(sql);
    const url = new URL(request.url);

    if (url.pathname === "/api/bootstrap") {
      const key = request.headers.get("X-Admin-Key");
      if (key !== env.ADMIN_KEY) return new Response("forbidden", { status: 403 });
      const ts = nowSec();
      await ensureSystemAccounts(sql, ts);
      const bot = makeBot(env);
      const me = await bot.api.getMe();
      await bot.api.setWebhook(`https://${url.hostname}/webhook/telegram`, {
        secret_token: env.WEBHOOK_SECRET,
        drop_pending_updates: false,
      });
      await bot.api.setMyCommands([
        { command: "start", description: "регистрация" },
        { command: "me", description: "логин и баланс" },
        { command: "balance", description: "баланс" },
        { command: "send", description: "перевод" },
        { command: "history", description: "история" },
        { command: "promo", description: "активация кода" },
        { command: "tasks", description: "задания" },
        { command: "market", description: "рынок заданий" },
        { command: "market_new", description: "выложить задание на рынок" },
        { command: "profile", description: "профиль" },
        { command: "admin", description: "админские очереди" },
        { command: "task", description: "задание / очередь (админ)" },
        { command: "queue", description: "очередь рассмотрения" },
        { command: "report", description: "обращение" },
        { command: "myreports", description: "мои жалобы" },
        { command: "reports", description: "очередь жалоб (админ)" },
        { command: "code", description: "создать QR или промокод (owner)" },
        { command: "codes", description: "список кодов (owner)" },
        { command: "stats", description: "статистика (owner)" },
        { command: "flags", description: "состояние модулей (owner)" },
        { command: "flag", description: "управление модулями (owner)" },
        { command: "role", description: "назначить роль (owner)" },
        { command: "grant", description: "начислить виты (owner)" },
        { command: "correct", description: "корректировка баланса (owner)" },
        { command: "freeze", description: "заморозка участника (админ)" },
        { command: "repair", description: "аварийный режим" },
        { command: "help", description: "справка" },
        ...(env.TEST_MODE === "true" ? [{ command: "testgrant", description: "тестово начислить себе" }] : []),
      ]);
      const owner = await sql.all<{ tg_id: number }>("SELECT tg_id FROM accounts WHERE role = 'owner' AND tg_id IS NOT NULL AND deleted_at IS NULL");
    for (const account of owner) {
      await bot.api.setMyCommands([
        { command: "start", description: "регистрация" },
        { command: "me", description: "логин и баланс" },
        { command: "balance", description: "баланс" },
        { command: "send", description: "перевод" },
        { command: "history", description: "история" },
        { command: "promo", description: "активация кода" },
        { command: "tasks", description: "задания" },
        { command: "market", description: "рынок заданий" },
        { command: "market_new", description: "выложить задание на рынок" },
        { command: "profile", description: "профиль" },
        { command: "admin", description: "админские очереди" },
        { command: "task", description: "создать задание / очередь" },
        { command: "queue", description: "очередь рассмотрения" },
        { command: "report", description: "обращение" },
        { command: "myreports", description: "мои жалобы" },
        { command: "reports", description: "очередь жалоб" },
        { command: "codes", description: "список кодов" },
        { command: "stats", description: "статистика" },
        { command: "flags", description: "состояние модулей" },
        { command: "flag", description: "управление модулями" },
        { command: "role", description: "назначить роль" },
        { command: "grant", description: "начислить виты" },
        { command: "correct", description: "корректировка баланса" },
        { command: "freeze", description: "заморозка участника" },
        { command: "repair", description: "аварийный режим" },
        { command: "help", description: "справка" },
        ...(env.TEST_MODE === "true" ? [{ command: "testgrant", description: "тестово начислить себе" }] : []),
      ], { scope: { type: "chat", chat_id: account.tg_id } });
    }
      const moderators = await sql.all<{ tg_id: number }>("SELECT tg_id FROM accounts WHERE role = 'admin' AND tg_id IS NOT NULL AND deleted_at IS NULL");
      for (const account of moderators) {
        await bot.api.setMyCommands([
          { command: "start", description: "регистрация" },
          { command: "me", description: "логин и баланс" },
          { command: "balance", description: "баланс" },
          { command: "send", description: "перевод" },
          { command: "history", description: "история" },
          { command: "promo", description: "активация кода" },
          { command: "tasks", description: "задания" },
        { command: "market", description: "рынок заданий" },
        { command: "market_new", description: "выложить задание на рынок" },
        { command: "profile", description: "профиль" },
        { command: "admin", description: "админские очереди" },
          { command: "task", description: "создать задание / очередь" },
          { command: "queue", description: "очередь рассмотрения" },
          { command: "report", description: "обращение" },
          { command: "myreports", description: "мои жалобы" },
          { command: "reports", description: "очередь жалоб" },
          { command: "freeze", description: "заморозка участника" },
          { command: "repair", description: "аварийный режим" },
          { command: "help", description: "справка" },
        ], { scope: { type: "chat", chat_id: account.tg_id } });
      }
      return Response.json({ ok: true, bot: me.username, owner_command_scopes: owner.length, admin_command_scopes: moderators.length });
    }

    if (url.pathname === "/webhook/telegram") {
      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (secret !== env.WEBHOOK_SECRET) return new Response("unauthorized", { status: 401 });

      let updateId = 0;
      try {
        const peek = (await request.clone().json()) as { update_id?: number };
        updateId = peek.update_id ?? 0;
      } catch {
        return new Response("bad update", { status: 400 });
      }
      if (updateId && !(await claimUpdate(sql, updateId, "tg", nowSec()))) {
        return Response.json({ ok: true, skipped: true });
      }

      const bot = makeBot(env);
      registerHandlers(bot, { sql, flags, settings, rand: secureRand(), testMode: env.TEST_MODE === "true", botToken: env.BOT_TOKEN, kv: env.KV });
      // webhookCallback в grammy зовёт bot.handleUpdate напрямую, минуя bot.catch:
      // ошибка отправки (чат заблокирован и т.п.) вылетела бы в 500, и Telegram
      // повторил бы апдейт. Апдейт уже учтён в ops, поэтому отвечаем 200.
      try {
        return await webhookCallback(bot, "cloudflare-mod")(request);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("webhook handler error:", msg.slice(0, 300));
        return Response.json({ ok: true, handled: false });
      }
    }

    const api = buildApi({ sql, flags, settings, rand: secureRand(), botToken: env.BOT_TOKEN });
    return api.fetch(request, env);
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const sql = d1Sql(env.DB);
    const ts = nowSec();
    const settings = await loadSettings(sql);

    // Автоснятие флагов: срок лежит в значении "1|<unix>". Истёкшие снимаем и уведомляем.
    // Сверка целостности сюда не входит: на Free-плане крон ограничен 10 мс CPU,
    // полное сканирование журнала туда не влезает. Сверка — по запросу владельца
    // через /api/admin/integrity.
    const listed = await env.KV.list({ prefix: "flag:" });
    const expired: string[] = [];
    for (const k of listed.keys) {
      const raw = await env.KV.get(k.name);
      if (raw === null) continue;
      const i = raw.indexOf("|");
      if (i < 0) continue;
      if (raw.slice(0, i) === "1" && Date.now() / 1000 >= Number(raw.slice(i + 1))) {
        expired.push(k.name);
        await env.KV.delete(k.name);
      }
    }
    if (expired.length && settings.adminChatId) {
      try {
        const bot = makeBot(env);
        await bot.api.sendMessage(settings.adminChatId, `Автоматически сняты флаги: ${expired.map((e) => e.replace("flag:", "")).join(", ")}`);
      } catch (e) {
        console.error("notify failed:", String(e).slice(0, 200));
      }
      await audit(sql, ts, null, "flag_change", null, `auto-expired: ${expired.join(",")}`);
    }
  },
} satisfies ExportedHandler<Env>;
