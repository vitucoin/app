import { Bot, webhookCallback } from "grammy";
import type { Env } from "./types";
import { d1Sql } from "./types";
import { nowSec } from "./time";
import { loadSettings } from "./settings";
import { flagExpirySec, kvFlagStore } from "./flags";
import { secureRand } from "./logins";
import { ensureSystemAccounts } from "./domain/accounts";
import { registerHandlers } from "./bot/handlers";
import { buildApi } from "./api";
import { claimUpdate } from "./domain/ops";
import { audit } from "./audit";

function makeBot(env: Env, sql?: ReturnType<typeof d1Sql>) {
  // TG_API_ROOT задаётся только в локальной разработке (мок api.telegram.org);
  // в проде переменная не установлена и grammy использует стандартный адрес.
  const bot = new Bot(env.BOT_TOKEN, env.TG_API_ROOT ? { client: { apiRoot: env.TG_API_ROOT } } : undefined);
  // Пользователь мог заблокировать бота или удалить чат: ошибка отправки
  // не должна ронять вебхук в 500, иначе Telegram будет повторять апдейт.
  // Ошибка пишется в audit_log (F-013): console.* в проде не сохраняется,
  // а молча проглоченный сбой не диагностируется задним числом.
  bot.catch(async (err) => {
    const e = err.error;
    const msg = e instanceof Error ? e.message : String(e).slice(0, 300);
    console.error("bot error:", msg);
    if (sql) await audit(sql, nowSec(), null, "bot_error", null, msg.slice(0, 300));
  });
  return bot;
}

interface BotCommandEntry {
  command: string;
  description: string;
}

/** Базовое меню — то, что видит обычный участник. */
function userCommands(_testMode = false): BotCommandEntry[] {
  return [
    { command: "start", description: "Регистрация и приветствие" },
    { command: "me", description: "Логин, роль и баланс" },
    { command: "send", description: "Перевести виты" },
    { command: "history", description: "Последние операции" },
    { command: "promo", description: "Активировать код" },
    { command: "tasks", description: "Задания школы с наградой" },
    { command: "market", description: "Задания участников за виты" },
    { command: "market_new", description: "Предложить задание на рынок" },
    { command: "myorders", description: "Мои заказы, заявки и отклики" },
    { command: "search", description: "Найти участника по логину" },
    { command: "profile", description: "Профиль и репутация" },
    { command: "report", description: "Обращение к администрации" },
    { command: "myreports", description: "Мои обращения и ответы" },
    { command: "delme", description: "Удалить свой аккаунт" },
    { command: "help", description: "Все команды" },
  ];
}

/** Меню администратора: базовое плюс модерация. */
function adminCommands(testMode: boolean): BotCommandEntry[] {
  return [
    ...userCommands(testMode).filter((c) => c.command !== "help"),
    { command: "admin", description: "Очереди: жалобы, отклики, рынок" },
    { command: "queue", description: "Отклики на задания и начисления" },
    { command: "reports", description: "Жалобы по темам" },
    { command: "task", description: "Создать школьное задание (/task new)" },
    { command: "help", description: "Все команды" },
  ];
}

/** Меню владельца: всё, включая движение витов и управление модулями. */
function ownerCommands(testMode: boolean): BotCommandEntry[] {
  return [
    ...adminCommands(testMode).filter((c) => c.command !== "help"),
    { command: "code", description: "Создать QR или промокод" },
    { command: "codes", description: "Список всех кодов" },
    { command: "grant", description: "Начислить виты участнику" },
    { command: "correct", description: "Корректировка баланса" },
    { command: "role", description: "Назначить роль" },
    { command: "stats", description: "Статистика системы" },
    { command: "flags", description: "Состояние модулей" },
    { command: "flag", description: "Включить или выключить модуль" },
    { command: "repair", description: "Аварийный режим" },
    { command: "set", description: "Изменить настройку экономики" },
    { command: "audit", description: "Последние записи журнала аудита" },
    ...(testMode ? [{ command: "testgrant", description: "Тестовое начисление себе" }] : []),
    { command: "help", description: "Все команды" },
  ];
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const sql = d1Sql(env.DB);
    const flags = kvFlagStore(env.KV);
    const settings = await loadSettings(sql);
    const url = new URL(request.url);

    if (url.pathname === "/api/bootstrap") {
      const key = request.headers.get("X-Admin-Key");
      // F-014: fail-closed — пустой/незаданный секрет не должен открывать
      // bootstrap запросу с пустым заголовком.
      if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) return new Response("forbidden", { status: 403 });
      const ts = nowSec();
      await ensureSystemAccounts(sql, ts);
      const bot = makeBot(env);
      const me = await bot.api.getMe();
      await bot.api.setWebhook(`https://${url.hostname}/webhook/telegram`, {
        secret_token: env.WEBHOOK_SECRET,
        drop_pending_updates: false,
      });
      const testMode = env.TEST_MODE === "true";
      // Обычным участникам видно только их команды; админам и владельцу — расширенное меню.
      await bot.api.setMyCommands(userCommands(testMode));
      const owners = await sql.all<{ tg_id: number }>("SELECT tg_id FROM accounts WHERE role = 'owner' AND tg_id IS NOT NULL AND deleted_at IS NULL");
      for (const account of owners) {
        await bot.api.setMyCommands(ownerCommands(testMode), { scope: { type: "chat", chat_id: account.tg_id } });
      }
      const moderators = await sql.all<{ tg_id: number }>("SELECT tg_id FROM accounts WHERE role = 'admin' AND tg_id IS NOT NULL AND deleted_at IS NULL");
      for (const account of moderators) {
        await bot.api.setMyCommands(adminCommands(testMode), { scope: { type: "chat", chat_id: account.tg_id } });
      }
      return Response.json({ ok: true, bot: me.username, owner_command_scopes: owners.length, admin_command_scopes: moderators.length });
    }

    if (url.pathname === "/webhook/telegram") {
      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      // F-014: fail-closed — пустой секрет не должен приниматься за валидный.
      if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) return new Response("unauthorized", { status: 401 });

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

      const bot = makeBot(env, sql);
      registerHandlers(bot, { sql, flags, settings, rand: secureRand(), testMode: env.TEST_MODE === "true", botToken: env.BOT_TOKEN, db: env.DB, kv: env.KV });
      // webhookCallback в grammy зовёт bot.handleUpdate напрямую, минуя bot.catch:
      // ошибка отправки (чат заблокирован и т.п.) вылетела бы в 500, и Telegram
      // повторил бы апдейт. Апдейт уже учтён в ops, поэтому отвечаем 200.
      // Ошибка пишется в audit_log (F-016): апдейт потерян необратимо, но след
      // остаётся — диагностика через /audit владельца и RUNBOOK.
      try {
        return await webhookCallback(bot, "cloudflare-mod")(request);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("webhook handler error:", msg.slice(0, 300));
        try {
          await audit(sql, nowSec(), null, "webhook_error", updateId || null, msg.slice(0, 300));
        } catch {
          // запись ошибки не должна ронять ответ вебхука
        }
        return Response.json({ ok: true, handled: false });
      }
    }

    const api = buildApi({
      sql,
      flags,
      settings,
      rand: secureRand(),
      botToken: env.BOT_TOKEN,
      botUsername: env.BOT_USERNAME,
      buildVersion: env.BUILD_VERSION,
    });
    return api.fetch(request, env);
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const sql = d1Sql(env.DB);
    const ts = nowSec();
    const settings = await loadSettings(sql);

    // Автоснятие флагов: срок лежит в значении ("2|<срок>|<значение>" или legacy
    // "1|<срок>"). Истёкшие снимаем и уведомляем. Физический TTL в KV теперь тоже
    // ставится (F-008), но legacy-ключи и страховка от рассинхрона — за кроном.
    // Сверка целостности сюда не входит: на Free-плане крон ограничен 10 мс CPU,
    // полное сканирование журнала туда не влезает. Сверка — по запросу владельца
    // через /api/admin/integrity.
    const listed = await env.KV.list({ prefix: "flag:" });
    const expired: string[] = [];
    for (const k of listed.keys) {
      const raw = await env.KV.get(k.name);
      if (raw === null) continue;
      const expiry = flagExpirySec(raw);
      if (expiry !== null && Date.now() / 1000 >= expiry) {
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

    // F-008: чистка растущих таблиц. ops — журнал идемпотентности апдейтов,
    // нужен только против недавних повторов; wizard_states лениво чистятся при
    // чтении, но брошенные мастера оставались навсегда. Объёмы малы (DELETE по
    // индексу), в бюджет 10 мс укладывается.
    try {
      await sql.run("DELETE FROM ops WHERE ts < ?", ts - 90 * 86400);
      await sql.run("DELETE FROM wizard_states WHERE expires_at < ?", ts);
    } catch (e) {
      console.error("cron cleanup failed:", String(e).slice(0, 200));
    }
  },
} satisfies ExportedHandler<Env>;
