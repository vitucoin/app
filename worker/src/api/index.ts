import { Hono, type Context } from "hono";
import type { AccountRow, Sql } from "../types";
import { DomainError } from "../types";
import type { FlagStore, FlagName } from "../flags";
import { MODULES, allFlags, isModuleOn, setFlag } from "../flags";
import type { Settings } from "../settings";
import { listSettableKeys, setSetting } from "../settings";
import { nowSec } from "../time";
import { verifyInitData } from "../auth/initdata";
import { assertActive, assertModerator, assertOwner, canRepair } from "../domain/roles";
import { balanceOf, ensureConfiguredOwner, findByLogin, findByTgId } from "../domain/accounts";
import { accrue, correct, history, integrityCheck, transfer } from "../domain/money";
import { activateCode, codeActivations, createCode, deleteCode, listCodes } from "../domain/codes";
import { createTask, listOpenTasks, pendingSubmissions, pendingTaskRewards, reviewSubmission, submitTask, grantApprovedTaskReward } from "../domain/tasks";
import { answerReport, createReport, listReports, reportsOf } from "../domain/reports";
import { getProfile, rateSchool } from "../domain/profiles";
import { createMarketLot, listMarketLots, moderateMarketLot, applyToMarketLot, approveMarketApplication, deliverMarketOrder, confirmMarketOrder, disputeMarketOrder, rateOrder, addMarketMessage, resolveMarketDispute } from "../domain/market";
import { checkTransferRate, registerTransfer } from "../ratelimit";
import { audit } from "../audit";
import qr from "qr-image";
import { telegramCreditNotifier, telegramAdminNotifier } from "../notifications";

export interface ApiDeps {
  sql: Sql;
  flags: FlagStore;
  settings: Settings;
  rand: () => number;
  botToken: string;
  /** Имя бота этого контура (BOT_USERNAME из wrangler vars) — deep-link QR (F-007). */
  botUsername?: string;
  /** Короткий git-sha деплоя (BUILD_VERSION из CI) — для /api/health (F-009). */
  buildVersion?: string;
}

interface Ctx {
  sql: Sql;
  flags: FlagStore;
  settings: Settings;
  rand: () => number;
  acc: AccountRow;
  ts: number;
}

type Handler = (c: Context) => Promise<Response>;
type Inner = (c: Ctx, body: Record<string, unknown>, params: Record<string, string>, query: Record<string, string>) => Promise<unknown>;

const caps = (s: Settings) => ({ capMonth: s.capMonth, capDay: s.capDay, capSeason: s.capSeason });

/** Денежные и админ-роуты требуют свежую initData (F-004: replay-окно 1 час). */
const FRESH_SEC = 3600;

/** Целочисленный :id из пути — NaN в bind ронял запрос в 500 (F-006). */
function intParam(v: string | undefined): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new DomainError("Некорректный идентификатор", 404);
  return n;
}

/** Экранирование метасимволов LIKE (S5-F07): % _ \ ищутся буквально. */
function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}

export function buildApi(deps: ApiDeps): Hono {
  const app = new Hono();

  async function auth(c: Context, maxAgeSec?: number): Promise<{ ok: true; acc: AccountRow } | { ok: false; status: 401 | 403; message: string }> {
    const raw = c.req.header("X-Init-Data") ?? "";
    if (!raw) return { ok: false, status: 401, message: "Нет initData" };
    const v = await verifyInitData(raw, deps.botToken, nowSec(), maxAgeSec);
    if (!v.ok) return { ok: false, status: 401, message: v.reason };
    const acc = await findByTgId(deps.sql, v.data.user.id);
    if (!acc || acc.deleted_at !== null) return { ok: false, status: 403, message: "Участник не зарегистрирован или удалён" };
    return { ok: true, acc: await ensureConfiguredOwner(deps.sql, acc, nowSec()) };
  }

  async function readBody(c: Context): Promise<Record<string, unknown>> {
    try {
      return (await c.req.json()) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  function wrap(requireOwnerModerator: boolean, handler: Inner, opts?: { maxAgeSec?: number }): Handler {
    return async (c) => {
      const a = await auth(c, opts?.maxAgeSec);
      if (!a.ok) return c.json({ error: a.message }, a.status);
      if (requireOwnerModerator) {
        try {
          assertModerator(a.acc);
        } catch (e) {
          return c.json({ error: (e as Error).message }, 403);
        }
      } else {
        try {
          assertActive(a.acc);
        } catch (e) {
          return c.json({ error: (e as Error).message }, 403);
        }
      }
      const body = await readBody(c);
      const ctx: Ctx = { sql: deps.sql, flags: deps.flags, settings: deps.settings, rand: deps.rand, acc: a.acc, ts: nowSec() };
      try {
        const out = await handler(ctx, body, c.req.param(), c.req.query());
        return c.json(out);
      } catch (e) {
        if (e instanceof DomainError) return c.json({ error: e.message }, (e.status ?? 400) as 400);
        if (/insufficient funds/.test(String((e as Error).message ?? e))) return c.json({ error: "Недостаточно витов" }, 400);
        throw e;
      }
    };
  }

  const withUser = (h: Inner, opts?: { maxAgeSec?: number }): Handler => wrap(false, h, opts);
  const withAdmin = (h: Inner, opts?: { maxAgeSec?: number }): Handler => wrap(true, h, opts);

  /** Рубильник рынка (F-022): пользовательские операции рынка останавливаются флагом. */
  async function assertMarketOn(flags: FlagStore): Promise<void> {
    if (!(await isModuleOn(flags, "market"))) throw new DomainError("Рынок временно отключён: идут технические работы");
  }

  // F-009: health отдаёт версию деплоя и состояние флагов — диагностика инцидента
  // без bundle-маркеров (RUNBOOK).
  app.get("/api/health", async (c) => c.json({ ok: true, ts: nowSec(), version: deps.buildVersion || "dev", flags: await allFlags(deps.flags) }));

  app.get("/api/flags", async (c) => {
    const a = await auth(c);
    if (!a.ok) return c.json({ error: a.message }, a.status);
    return c.json({ flags: await allFlags(deps.flags) });
  });

  app.get("/api/me", withUser(async ({ sql, acc }) => ({
    ...(await getProfile(sql, acc.id)),
    balance: await balanceOf(sql, acc.id),
  })));

  app.get("/api/profiles/:id", withUser(async ({ sql }, _body, params) => getProfile(sql, intParam(params.id))));

  app.post("/api/profiles/:id/school-rating", withUser(async ({ sql, acc, ts }, body, params) => {
    const result = await rateSchool(sql, { raterId: acc.id, targetId: intParam(params.id), score: Number(body.score), comment: typeof body.comment === "string" ? body.comment : null, ts });
    if (!result.ok) throw new DomainError(result.reason);
    return result;
  }, { maxAgeSec: FRESH_SEC }));

  app.get("/api/history", withUser(async ({ sql, acc }) => ({ items: await history(sql, acc.id, 50) })));

  app.get("/api/recipients", withUser(async ({ sql, acc }) => {
    const rows = await sql.all<{ id: number; login: string; nick: string }>(
      `SELECT a.id, a.login, a.nick FROM accounts a JOIN ledger l ON l.to_id = a.id
       WHERE l.from_id = ? AND a.deleted_at IS NULL GROUP BY a.id ORDER BY MAX(l.ts) DESC LIMIT 10`,
      acc.id,
    );
    return { items: rows };
  }));

  app.post("/api/transfer", withUser(async ({ sql, flags, settings, acc, ts }, body) => {
    if (!(await isModuleOn(flags, "transfers"))) throw new DomainError("Переводы временно отключены: идут технические работы, ваши виты на месте");
    const target = await findByLogin(sql, String(body.login ?? ""));
    const amount = Number(body.amount);
    if (!target || target.deleted_at !== null) throw new DomainError("Получатель не найден");
    assertActive(target);
    if (!Number.isInteger(amount) || amount < settings.transferMin) throw new DomainError(`сумма — целое не меньше ${settings.transferMin}`);
    const rate = await checkTransferRate(flags, settings, acc.id, target.id, ts);
    if (!rate.ok) throw new DomainError(rate.reason);
    const opId = `api:tr:${acc.id}:${target.id}:${amount}:${ts}:${Math.floor(deps.rand() * 1e9)}`;
    await transfer(sql, { fromId: acc.id, toId: target.id, amount }, opId, ts, telegramCreditNotifier(sql, deps.botToken));
    await registerTransfer(flags, settings, acc.id, target.id, ts);
    return { ok: true, balance: await balanceOf(sql, acc.id) };
  }, { maxAgeSec: FRESH_SEC }));

  app.post("/api/promo", withUser(async ({ sql, flags, settings, acc, ts }, body) => {
    if (!(await isModuleOn(flags, "promo"))) throw new DomainError("Активация кодов временно отключена");
    const code = String(body.code ?? "");
    const r = await activateCode(sql, { ...caps(settings), qrOldPercent: settings.qrOldPercent, qrUsesPerAccount: settings.qrUsesPerAccount, qrNewUserHours: settings.qrNewUserHours }, { code, accountId: acc.id, accountCreatedAt: acc.created_at, opId: `api:promo:${acc.id}:${code}:${ts}:${Math.floor(deps.rand() * 1e9)}` }, ts, telegramCreditNotifier(sql, deps.botToken));
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true, amount: r.amount };
  }, { maxAgeSec: FRESH_SEC }));

  app.post("/api/market/lots/:id/apply", withUser(async ({ sql, flags, acc, ts }, _body, params) => {
    await assertMarketOn(flags);
    return applyToMarketLot(sql, { lotId: intParam(params.id), applicantId: acc.id, ts });
  }, { maxAgeSec: FRESH_SEC }));

  app.post("/api/market/applications/:id/approve", withUser(async ({ sql, flags, acc, ts, settings }, _body, params) => {
    await assertMarketOn(flags);
    return approveMarketApplication(sql, { applicationId: intParam(params.id), authorId: acc.id, feePercent: settings.marketFeePercent, ts });
  }, { maxAgeSec: FRESH_SEC }));

  app.post("/api/market/orders/:id/deliver", withUser(async ({ sql, flags, acc, ts }, body, params) => {
    await assertMarketOn(flags);
    return deliverMarketOrder(sql, { orderId: intParam(params.id), sellerId: acc.id, proofFileId: typeof body.proof_file_id === "string" ? body.proof_file_id : null, ts });
  }, { maxAgeSec: FRESH_SEC }));

  app.post("/api/market/orders/:id/rate", withUser(async ({ sql, flags, acc, ts }, body, params) => {
    await assertMarketOn(flags);
    return rateOrder(sql, { orderId: intParam(params.id), raterId: acc.id, score: Number(body.score), comment: typeof body.comment === "string" ? body.comment : null, ts });
  }));

  app.post("/api/market/lots/:id/messages", withUser(async ({ sql, flags, acc, ts }, body, params) => {
    await assertMarketOn(flags);
    return addMarketMessage(sql, { lotId: intParam(params.id), orderId: body.order_id == null ? null : Number(body.order_id), senderId: acc.id, kind: String(body.kind ?? "text") as "text"|"photo"|"video", body: typeof body.body === "string" ? body.body : null, fileId: typeof body.file_id === "string" ? body.file_id : null, ts });
  }));

  app.post("/api/market/orders/:id/confirm", withUser(async ({ sql, flags, acc, ts }, _body, params) => {
    await assertMarketOn(flags);
    return confirmMarketOrder(sql, { orderId: intParam(params.id), buyerId: acc.id, ts });
  }, { maxAgeSec: FRESH_SEC }));

  app.post("/api/market/orders/:id/dispute", withUser(async ({ sql, flags, acc, ts }, body, params) => {
    await assertMarketOn(flags);
    return disputeMarketOrder(sql, { orderId: intParam(params.id), accountId: acc.id, reason: String(body.reason ?? ""), ts });
  }, { maxAgeSec: FRESH_SEC }));

  app.get("/api/market/lots", withUser(async ({ sql }, _body, _params, query) => ({ items: await listMarketLots(sql, query.kind === "offer" || query.kind === "want" ? query.kind : undefined) })));

  app.post("/api/market/lots", withUser(async ({ sql, flags, acc, ts }, body) => {
    await assertMarketOn(flags);
    const lot = await createMarketLot(sql, { authorId: acc.id, title: String(body.title ?? ""), description: String(body.description ?? ""), price: Number(body.price), proofRequired: body.proof_required === true, kind: body.kind === "offer" ? "offer" : "want", ts });
    return { ok: true, id: lot.id, moderation_status: lot.moderation_status };
  }, { maxAgeSec: FRESH_SEC }));

  // Админ-роуты рынка флагом market не гейтятся: модерация обязана работать
  // и при рубильнике (остановка касается пользовательских операций).
  app.get("/api/admin/market/applications", withAdmin(async ({ sql }) => ({ items: await sql.all("SELECT a.*, l.title, l.price, p.login AS applicant_login, p.nick AS applicant_nick FROM market_applications a JOIN market_lots l ON l.id=a.lot_id JOIN accounts p ON p.id=a.applicant_id WHERE a.status='pending' ORDER BY a.id LIMIT 100") })));

  app.get("/api/admin/market/disputes", withAdmin(async ({ sql }) => ({ items: await sql.all("SELECT o.*, l.title FROM market_orders o JOIN market_lots l ON l.id=o.lot_id WHERE o.status='disputed' ORDER BY o.id LIMIT 100") })));

  app.post("/api/admin/market/orders/:id/resolve", withAdmin(async ({ sql, acc, ts }, body, params) => {
    const winner = body.winner === "seller" || body.winner === "buyer" ? body.winner : null;
    if (!winner) throw new DomainError("winner должен быть buyer или seller");
    const result = await resolveMarketDispute(sql, {orderId: intParam(params.id), moderatorId: acc.id, winner, ts});
    if (!result.ok) throw new DomainError(result.reason);
    return result;
  }, { maxAgeSec: FRESH_SEC }));

  app.get("/api/admin/market/lots", withAdmin(async ({ sql }) => ({ items: await sql.all("SELECT * FROM market_lots WHERE moderation_status = 'pending' ORDER BY id LIMIT 100") })));

  app.post("/api/admin/market/lots/:id/moderate", withAdmin(async ({ sql, acc, ts }, body, params) => {
    const result = await moderateMarketLot(sql, { lotId: intParam(params.id), moderatorId: acc.id, approve: body.approve === true, reason: typeof body.reason === "string" ? body.reason : null, ts });
    if (!result.ok) throw new DomainError(result.reason);
    return result;
  }, { maxAgeSec: FRESH_SEC }));

  app.get("/api/tasks", withUser(async ({ sql, ts }) => ({ items: await listOpenTasks(sql, ts) })));

  app.post("/api/tasks/:id/submit", withUser(async ({ sql, acc, ts }, body, params) => {
    if (!(await isModuleOn(deps.flags, "tasks"))) throw new DomainError("Модуль заданий отключён");
    const r = await submitTask(sql, { taskId: intParam(params.id), accountId: acc.id, proofFileId: (body.proof_file_id as string) ?? null, comment: (body.comment as string) ?? null }, ts);
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true, submission_id: r.submissionId };
  }, { maxAgeSec: FRESH_SEC }));

  app.post("/api/reports", withUser(async ({ sql, acc, ts }, body) => {
    if (!(await isModuleOn(deps.flags, "reports"))) throw new DomainError("Приём обращений временно отключён");
    // S5-F08: лимит жалоб на аккаунт (через D1, не KV — см. F-003 про счётчики KV).
    const recent = await sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM reports WHERE account_id = ? AND created_at > ?", acc.id, ts - 3600);
    if ((recent[0]?.n ?? 0) >= 5) throw new DomainError("Слишком много обращений за час, попробуйте позже");
    const rep = await createReport(sql, { accountId: acc.id, tag: String(body.tag ?? ""), text: (body.text as string) ?? null, refKind: (body.ref_kind as string) ?? null, refId: body.ref_id != null ? Number(body.ref_id) : null }, ts);
    await telegramAdminNotifier(sql, deps.botToken, deps.settings.adminChatId, `Новая жалоба ${rep.tag} #${rep.number}`);
    return { ok: true, number: rep.number };
  }));

  app.get("/api/reports/mine", withUser(async ({ sql, acc }) => ({ items: await reportsOf(sql, acc.id) })));

  // --- админка ---

  app.get("/api/admin/reports", withAdmin(async ({ sql }, _body, _params, query) => ({
    // S5-F13: page/pageSize проброшены из query (раньше всегда первые 10).
    items: await listReports(sql, query.status ?? null, query.tag ?? null, Math.max(0, Number(query.page ?? 0) || 0), Math.min(Math.max(1, Number(query.pageSize ?? 10) || 10), 100)),
  })));

  app.post("/api/admin/reports/:id/answer", withAdmin(async ({ sql, acc, ts }, body, params) => {
    const rep = await answerReport(sql, { reportId: intParam(params.id), answer: String(body.answer ?? ""), byId: acc.id }, ts);
    return { ok: true, status: rep.status, number: rep.number };
  }, { maxAgeSec: FRESH_SEC }));

  app.get("/api/admin/submissions", withAdmin(async ({ sql }) => ({ items: await pendingSubmissions(sql) })));

  app.post("/api/admin/submissions/:id/review", withAdmin(async ({ sql, acc, ts }, body, params) => {
    const r = await reviewSubmission(sql, caps(deps.settings), { submissionId: intParam(params.id), approve: body.approve === true, rejectReason: (body.reject_reason as string) ?? null, reviewerId: acc.id, opId: `api:rv:${acc.id}:${params.id}:${ts}` }, ts);
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true };
  }, { maxAgeSec: FRESH_SEC }));

  app.get("/api/admin/task-rewards", withAdmin(async ({ sql }) => ({ items: await pendingTaskRewards(sql) })));

  app.post("/api/admin/task-rewards/:id/grant", withAdmin(async ({ sql, acc, ts, settings }, _body, params) => {
    assertOwner(acc);
    // F-031: канонический op_id живёт в домене — бот и API больше не могут
    // провести одну награду дважды.
    const r = await grantApprovedTaskReward(sql, caps(settings), { submissionId: intParam(params.id), ownerId: acc.id }, ts);
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true, account_id: r.accountId, amount: r.amount };
  }, { maxAgeSec: FRESH_SEC }));

  app.post("/api/admin/tasks", withAdmin(async ({ sql, acc, ts, settings }, body) => {
    if (!(await isModuleOn(deps.flags, "tasks"))) throw new DomainError("Модуль заданий отключён");
    const ranges = { small: settings.taskPriceSmall, medium: settings.taskPriceMedium, large: settings.taskPriceLarge };
    const t = await createTask(sql, ranges, {
      title: String(body.title ?? ""),
      description: (body.description as string) ?? null,
      price: Number(body.price),
      category: String(body.category) as never,
      proof: String(body.proof ?? "optional") as never,
      slots: body.slots != null && body.slots !== "" ? Number(body.slots) : null,
      expiresAt: body.expires_at != null ? Number(body.expires_at) : null,
      createdBy: acc.id,
    }, ts);
    return { ok: true, id: t.id };
  }, { maxAgeSec: FRESH_SEC }));

  // S5-F16: ?all=true (plaintext всех кодов) — только владелец; admin видит свои.
  app.get("/api/admin/codes", withAdmin(async ({ sql, acc }, _body, _params, query) => ({ items: await listCodes(sql, query.all === "true" && acc.role === "owner" ? null : acc.id) })));

  app.post("/api/admin/codes", withAdmin(async ({ sql, acc, ts, rand }, body) => {
    if (acc.role !== "owner" && acc.role !== "admin") throw new DomainError("Недостаточно прав: генерация кодов доступна владельцу и администратору", 403);
    if (!(await isModuleOn(deps.flags, "promo"))) throw new DomainError("Модуль кодов отключён");
    const row = await createCode(sql, rand, {
      kind: body.kind === "qr" ? "qr" : "promo",
      value: Number(body.value),
      maxActivations: Number(body.max_activations),
      hours: Number(body.hours),
      label: (body.label as string) ?? null,
      createdBy: acc.id,
    }, ts);
    // F-007: имя бота берётся из конфига контура (BOT_USERNAME), а не хардкодом —
    // QR тест-контура больше не ведёт в прод-бота.
    const botUsername = deps.botUsername || "ViTuCoin_bot";
    const link = row.kind === "qr" ? `https://t.me/${botUsername}?start=${row.code}` : null;
    return { ok: true, code: row.code, link, qr_svg: row.kind === "qr" ? String(qr.imageSync(link!, { type: "svg" })) : null };
  }, { maxAgeSec: FRESH_SEC }));

  app.get("/api/admin/codes/:id/activations", withAdmin(async ({ sql }, _body, params) => ({ items: await codeActivations(sql, intParam(params.id)) })));

  app.delete("/api/admin/codes/:id", withAdmin(async ({ sql, acc, ts }, _body, params) => {
    // F-021: владельца кода проверяет домен (created_by || owner).
    const r = await deleteCode(sql, { codeId: intParam(params.id), actorId: acc.id }, ts);
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true, burned: r.burned };
  }, { maxAgeSec: FRESH_SEC }));

  // withUser, а не withAdmin: дежурный (is_duty=1) имеет роль user, но ему
  // разрешён рубильник readonly — canRepair внутри ветки. Через withAdmin
  // (assertModerator) ветка была недостижима: дежурный получал 403 раньше неё.
  // Ролевые проверки для всех случаев — внутри хендлера, как в боте (/repair).
  app.post("/api/admin/flags", withUser(async (ctx, body) => {
    const name = String(body.module ?? "");
    // S5-F10: whitelist вместо `name as never` — неизвестный модуль больше не
    // создаёт мусорный flag-ключ.
    if (name !== "readonly" && !(MODULES as readonly string[]).includes(name)) throw new DomainError("Неизвестный модуль");
    const on = body.on === true;
    if (name === "readonly") {
      if (!canRepair(ctx.acc)) throw new DomainError("Рубильник доступен владельцу и дежурному");
    } else if (ctx.acc.role !== "owner") {
      throw new DomainError("Модулями управляет только владелец");
    }
    await setFlag(ctx.flags, name as FlagName, on, ctx.settings.repairTimeoutMinutes);
    // S5-F10: action в аудите отражает фактическое действие, а не всегда repair.
    const action = name === "readonly" ? (on ? "repair_on" : "repair_off") : (on ? "module_disable" : "module_enable");
    await audit(ctx.sql, ctx.ts, ctx.acc.id, action, null, `flag=${name}`);
    return { ok: true };
  }, { maxAgeSec: FRESH_SEC }));

  app.get("/api/admin/search", withAdmin(async ({ sql, acc, ts }, _body, _params, query) => {
    const q = (query.q ?? "").trim();
    if (!q) return { items: [] };
    const byLogin = await findByLogin(sql, q);
    // S5-F07: метасимволы LIKE экранируются — запрос «%» больше не отдаёт всех.
    const rows = byLogin ? [byLogin] : await sql.all<AccountRow>("SELECT * FROM accounts WHERE nick LIKE ? ESCAPE '\\' AND deleted_at IS NULL LIMIT 20", `%${likeEscape(q)}%`);
    await audit(sql, ts, acc.id, "search", null, `q=${q} hits=${rows.length}`);
    return { items: rows.map((r) => ({ id: r.id, login: r.login, nick: r.nick, role: r.role })) };
  }));

  app.get("/api/admin/stats", withAdmin(async ({ sql, acc }) => {
    assertOwner(acc);
    // S4-F09: «Выпущено витов» читается из season_counter — той же величины,
    // что учитывает capSeason; test_grant и legacy-тестовые не расходятся.
    const emitted = (await sql.all<{ t: number }>("SELECT COALESCE(total, 0) AS t FROM season_counter WHERE id = 1"))[0]!.t;
    const burned = (await sql.all<{ t: number }>("SELECT COALESCE(SUM(amount),0) AS t FROM ledger WHERE kind = 'burn'"))[0]!.t;
    const users = (await sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM accounts WHERE kind = 'user' AND deleted_at IS NULL"))[0]!.n;
    return { emitted, burned, users };
  }));

  /** Сверка целостности журнала и кэша балансов. Только владелец, по запросу. */
  app.get("/api/admin/integrity", withAdmin(async ({ sql, acc, ts }) => {
    assertOwner(acc);
    const diffs = await integrityCheck(sql);
    if (diffs.length) await audit(sql, ts, acc.id, "integrity_mismatch", null, JSON.stringify(diffs));
    return { ok: diffs.length === 0, diffs };
  }));

  /** F-011: настройки экономики меняются без деплоя — owner-only, whitelist, аудит. */
  app.get("/api/admin/settings", withAdmin(async ({ acc }) => {
    assertOwner(acc);
    return { settings: deps.settings, settable: listSettableKeys() };
  }));

  app.post("/api/admin/settings", withAdmin(async ({ sql, acc, ts }, body) => {
    assertOwner(acc);
    const key = String(body.key ?? "");
    await setSetting(sql, key, body.value, acc.id, ts);
    await audit(sql, ts, acc.id, "setting_change", null, `${key}=${JSON.stringify(body.value)}`);
    return { ok: true };
  }, { maxAgeSec: FRESH_SEC }));

  app.post("/api/admin/grant", withAdmin(async ({ sql, acc, ts, settings }, body) => {
    assertOwner(acc);
    const target = await findByLogin(sql, String(body.login ?? ""));
    if (!target) throw new DomainError("Участник не найден");
    const amount = Number(body.amount);
    const reason = String(body.reason ?? "");
    if (!Number.isInteger(amount) || amount <= 0 || !reason) throw new DomainError("Нужны целая положительная сумма и причина");
    // S5-F17: энтропия в op_id — два гранта в одну секунду больше не дают UNIQUE-500.
    const r = await accrue(sql, caps(settings), { toId: target.id, amount, kind: "accrual", reason, ref: null, actorId: acc.id, opId: `api:grant:${acc.id}:${target.id}:${amount}:${ts}:${Math.floor(deps.rand() * 1e9)}` }, ts);
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true };
  }, { maxAgeSec: FRESH_SEC }));

  app.post("/api/admin/correct", withAdmin(async ({ sql, acc, ts, settings }, body) => {
    assertOwner(acc);
    const target = await findByLogin(sql, String(body.login ?? ""));
    if (!target) throw new DomainError("Участник не найден");
    const amount = Number(body.amount);
    const r = await correct(sql, caps(settings), { accountId: target.id, amount, reason: String(body.reason ?? ""), actorId: acc.id, opId: `api:corr:${acc.id}:${target.id}:${ts}:${Math.floor(deps.rand() * 1e9)}` }, ts, amount > 0 ? telegramCreditNotifier(sql, deps.botToken) : undefined);
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true };
  }, { maxAgeSec: FRESH_SEC }));

  return app;
}
