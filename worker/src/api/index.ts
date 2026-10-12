import { Hono, type Context } from "hono";
import type { AccountRow, Sql } from "../types";
import { DomainError } from "../types";
import type { FlagStore } from "../flags";
import { allFlags, isModuleOn, setFlag } from "../flags";
import type { Settings } from "../settings";
import { nowSec } from "../time";
import { verifyInitData } from "../auth/initdata";
import { assertActive, assertModerator, assertOwner, canRepair } from "../domain/roles";
import { balanceOf, ensureConfiguredOwner, findByLogin, findByTgId, freeze, unfreeze } from "../domain/accounts";
import { accrue, correct, history, integrityCheck, transfer } from "../domain/money";
import { activateCode, codeActivations, createCode, listCodes } from "../domain/codes";
import { createTask, listOpenTasks, pendingSubmissions, pendingTaskRewards, reviewSubmission, submitTask, grantApprovedTaskReward } from "../domain/tasks";
import { answerReport, createReport, listReports, reportsOf } from "../domain/reports";
import { checkTransferRate, registerTransfer } from "../ratelimit";
import { audit } from "../audit";
import QRCode from "qrcode";
import { telegramCreditNotifier, telegramAdminNotifier } from "../notifications";

export interface ApiDeps {
  sql: Sql;
  flags: FlagStore;
  settings: Settings;
  rand: () => number;
  botToken: string;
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

export function buildApi(deps: ApiDeps): Hono {
  const app = new Hono();

  async function auth(c: Context): Promise<{ ok: true; acc: AccountRow } | { ok: false; status: 401 | 403; message: string }> {
    const raw = c.req.header("X-Init-Data") ?? "";
    if (!raw) return { ok: false, status: 401, message: "нет initData" };
    const v = await verifyInitData(raw, deps.botToken, nowSec());
    if (!v.ok) return { ok: false, status: 401, message: v.reason };
    const acc = await findByTgId(deps.sql, v.data.user.id);
    if (!acc || acc.deleted_at !== null) return { ok: false, status: 403, message: "участник не зарегистрирован или удалён" };
    return { ok: true, acc: await ensureConfiguredOwner(deps.sql, acc, nowSec()) };
  }

  async function readBody(c: Context): Promise<Record<string, unknown>> {
    try {
      return (await c.req.json()) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  function wrap(requireOwnerModerator: boolean, handler: Inner): Handler {
    return async (c) => {
      const a = await auth(c);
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
        if (e instanceof DomainError) return c.json({ error: e.message }, e.status as 400 | 403);
        if (/insufficient funds/.test(String((e as Error).message ?? e))) return c.json({ error: "недостаточно витов" }, 400);
        throw e;
      }
    };
  }

  const withUser = (h: Inner): Handler => wrap(false, h);
  const withAdmin = (h: Inner): Handler => wrap(true, h);

  app.get("/api/health", (c) => c.json({ ok: true, ts: nowSec() }));

  app.get("/api/flags", async (c) => {
    const a = await auth(c);
    if (!a.ok) return c.json({ error: a.message }, a.status);
    return c.json({ flags: await allFlags(deps.flags) });
  });

  app.get("/api/me", withUser(async ({ sql, acc }) => ({
    login: acc.login,
    nick: acc.nick,
    role: acc.role,
    is_duty: acc.is_duty === 1,
    balance: await balanceOf(sql, acc.id),
  })));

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
    if (!(await isModuleOn(flags, "transfers"))) throw new DomainError("переводы временно отключены: идут технические работы, ваши виты на месте");
    const target = await findByLogin(sql, String(body.login ?? ""));
    const amount = Number(body.amount);
    if (!target || target.deleted_at !== null) throw new DomainError("получатель не найден");
    assertActive(target);
    if (!Number.isInteger(amount) || amount < settings.transferMin) throw new DomainError(`сумма — целое не меньше ${settings.transferMin}`);
    const rate = await checkTransferRate(flags, settings, acc.id, target.id, ts);
    if (!rate.ok) throw new DomainError(rate.reason);
    const opId = `api:tr:${acc.id}:${target.id}:${amount}:${ts}:${Math.floor(Math.random() * 1e9)}`;
    await transfer(sql, { fromId: acc.id, toId: target.id, amount }, opId, ts, telegramCreditNotifier(sql, deps.botToken));
    await registerTransfer(flags, settings, acc.id, target.id, ts);
    return { ok: true, balance: await balanceOf(sql, acc.id) };
  }));

  app.post("/api/promo", withUser(async ({ sql, flags, settings, acc, ts }, body) => {
    if (!(await isModuleOn(flags, "promo"))) throw new DomainError("активация кодов временно отключена");
    const code = String(body.code ?? "");
    const r = await activateCode(sql, { ...caps(settings), qrOldPercent: settings.qrOldPercent, qrUsesPerAccount: settings.qrUsesPerAccount, qrNewUserHours: settings.qrNewUserHours }, { code, accountId: acc.id, accountCreatedAt: acc.created_at, opId: `api:promo:${acc.id}:${code}:${ts}` }, ts, telegramCreditNotifier(sql, deps.botToken));
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true, amount: r.amount };
  }));

  app.get("/api/tasks", withUser(async ({ sql, ts }) => ({ items: await listOpenTasks(sql, ts) })));

  app.post("/api/tasks/:id/submit", withUser(async ({ sql, acc, ts }, body, params) => {
    if (!(await isModuleOn(deps.flags, "tasks"))) throw new DomainError("модуль заданий отключён");
    const r = await submitTask(sql, { taskId: Number(params.id), accountId: acc.id, proofFileId: (body.proof_file_id as string) ?? null, comment: (body.comment as string) ?? null }, ts);
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true, submission_id: r.submissionId };
  }));

  app.post("/api/reports", withUser(async ({ sql, acc, ts }, body) => {
    if (!(await isModuleOn(deps.flags, "reports"))) throw new DomainError("приём обращений временно отключён");
    const rep = await createReport(sql, { accountId: acc.id, tag: String(body.tag ?? ""), text: (body.text as string) ?? null, refKind: (body.ref_kind as string) ?? null, refId: body.ref_id != null ? Number(body.ref_id) : null }, ts);
    await telegramAdminNotifier(sql, deps.botToken, deps.settings.adminChatId, `Новая жалоба ${rep.tag} #${rep.number}`);
    return { ok: true, number: rep.number };
  }));

  app.get("/api/reports/mine", withUser(async ({ sql, acc }) => ({ items: await reportsOf(sql, acc.id) })));

  // --- админка ---

  app.get("/api/admin/reports", withAdmin(async ({ sql }, body, params, query) => ({ items: await listReports(sql, query.status ?? null) })));

  app.post("/api/admin/reports/:id/answer", withAdmin(async ({ sql, acc, ts }, body, params) => {
    const rep = await answerReport(sql, { reportId: Number(params.id), answer: String(body.answer ?? ""), byId: acc.id }, ts);
    return { ok: true, status: rep.status, number: rep.number };
  }));

  app.get("/api/admin/submissions", withAdmin(async ({ sql }) => ({ items: await pendingSubmissions(sql) })));

  app.post("/api/admin/submissions/:id/review", withAdmin(async ({ sql, acc, ts }, body, params) => {
    const r = await reviewSubmission(sql, caps(deps.settings), { submissionId: Number(params.id), approve: body.approve === true, rejectReason: (body.reject_reason as string) ?? null, reviewerId: acc.id, opId: `api:rv:${acc.id}:${params.id}:${ts}` }, ts);
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true };
  }));

  app.get("/api/admin/task-rewards", withAdmin(async ({ sql }) => ({ items: await pendingTaskRewards(sql) })));

  app.post("/api/admin/task-rewards/:id/grant", withAdmin(async ({ sql, acc, ts, settings }, _body, params) => {
    assertOwner(acc);
    const r = await grantApprovedTaskReward(sql, caps(settings), { submissionId: Number(params.id), ownerId: acc.id, opId: `task-reward:${params.id}:${acc.id}` }, ts);
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true, account_id: r.accountId, amount: r.amount };
  }));

  app.post("/api/admin/tasks", withAdmin(async ({ sql, acc, ts, settings }, body) => {
    if (!(await isModuleOn(deps.flags, "tasks"))) throw new DomainError("модуль заданий отключён");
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
  }));

  app.get("/api/admin/codes", withAdmin(async ({ sql, acc }, body, params, query) => ({ items: await listCodes(sql, query.all === "true" ? null : acc.id) })));

  app.post("/api/admin/codes", withAdmin(async ({ sql, acc, ts, rand }, body) => {
    if (acc.role !== "owner" && acc.role !== "admin") throw new DomainError("недостаточно прав: генерация кодов доступна владельцу и администратору", 403);
    if (!(await isModuleOn(deps.flags, "promo"))) throw new DomainError("модуль кодов отключён");
    const row = await createCode(sql, rand, {
      kind: body.kind === "qr" ? "qr" : "promo",
      value: Number(body.value),
      maxActivations: Number(body.max_activations),
      hours: Number(body.hours),
      label: (body.label as string) ?? null,
      createdBy: acc.id,
    }, ts);
    const link = row.kind === "qr" ? `https://t.me/ViTuCoin_bot?start=${row.code}` : null;
    return { ok: true, code: row.code, link, qr_svg: row.kind === "qr" ? await QRCode.toString(link!, { type: "svg" }) : null };
  }));

  app.get("/api/admin/codes/:id/activations", withAdmin(async ({ sql }, body, params) => ({ items: await codeActivations(sql, Number(params.id)) })));

  app.post("/api/admin/flags", withAdmin(async (ctx, body) => {
    const name = String(body.module ?? "");
    const on = body.on === true;
    if (name === "readonly") {
      if (!canRepair(ctx.acc)) throw new DomainError("рубильник доступен владельцу и дежурному");
    } else if (ctx.acc.role !== "owner") {
      throw new DomainError("модулями управляет только владелец");
    }
    await setFlag(ctx.flags, name as never, on, ctx.settings.repairTimeoutMinutes);
    await audit(ctx.sql, ctx.ts, ctx.acc.id, on ? "repair_on" : "repair_off", null, `flag=${name}`);
    return { ok: true };
  }));

  app.get("/api/admin/search", withAdmin(async ({ sql, acc, ts }, body, params, query) => {
    const q = (query.q ?? "").trim();
    if (!q) return { items: [] };
    const byLogin = await findByLogin(sql, q);
    const rows = byLogin ? [byLogin] : await sql.all<AccountRow>("SELECT * FROM accounts WHERE nick LIKE ? AND deleted_at IS NULL LIMIT 20", `%${q}%`);
    await audit(sql, ts, acc.id, "search", null, `q=${q} hits=${rows.length}`);
    return { items: rows.map((r) => ({ id: r.id, login: r.login, nick: r.nick, role: r.role })) };
  }));

  app.get("/api/admin/stats", withAdmin(async ({ sql, acc }) => {
    assertOwner(acc);
    const emitted = (await sql.all<{ t: number }>("SELECT COALESCE(SUM(amount),0) AS t FROM ledger WHERE kind IN ('accrual','bonus')"))[0]!.t;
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

  app.post("/api/admin/grant", withAdmin(async ({ sql, acc, ts, settings }, body) => {
    assertOwner(acc);
    const target = await findByLogin(sql, String(body.login ?? ""));
    if (!target) throw new DomainError("участник не найден");
    const amount = Number(body.amount);
    const reason = String(body.reason ?? "");
    if (!Number.isInteger(amount) || amount <= 0 || !reason) throw new DomainError("нужны целая положительная сумма и причина");
    const r = await accrue(sql, caps(settings), { toId: target.id, amount, kind: "accrual", reason, ref: null, actorId: acc.id, opId: `api:grant:${acc.id}:${target.id}:${amount}:${ts}` }, ts);
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true };
  }));

  app.post("/api/admin/correct", withAdmin(async ({ sql, acc, ts, settings }, body) => {
    assertOwner(acc);
    const target = await findByLogin(sql, String(body.login ?? ""));
    if (!target) throw new DomainError("участник не найден");
    const amount = Number(body.amount);
    const r = await correct(sql, caps(settings), { accountId: target.id, amount, reason: String(body.reason ?? ""), actorId: acc.id, opId: `api:corr:${acc.id}:${target.id}:${ts}` }, ts, amount > 0 ? telegramCreditNotifier(sql, deps.botToken) : undefined);
    if (!r.ok) throw new DomainError(r.reason);
    return { ok: true };
  }));

  app.post("/api/admin/freeze", withAdmin(async ({ sql, acc, ts }, body) => {
    const target = await findByLogin(sql, String(body.login ?? ""));
    if (!target) throw new DomainError("участник не найден");
    if (target.frozen_at !== null) {
      await unfreeze(sql, acc.id, target.id, ts);
      return { ok: true, frozen: false };
    }
    await freeze(sql, acc.id, target.id, String(body.reason ?? "заморозка модератором"), ts);
    return { ok: true, frozen: true };
  }));

  return app;
}
