import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { balanceOf, ensureSystemAccounts, register, setRole } from "../src/domain/accounts";
import { accrue } from "../src/domain/money";
import { createCode } from "../src/domain/codes";
import { createReport } from "../src/domain/reports";
import { DEFAULT_SETTINGS } from "../src/settings";
import { memFlagStore, type FlagStore } from "../src/flags";
import { buildApi, type ApiDeps } from "../src/api";
import { signInitData } from "../src/auth/initdata";
import type { AccountRow } from "../src/types";

/**
 * Покрытие роутов src/api/index.ts: аутентификация (F-005: битый initData — 401,
 * не 500), валидация :id (F-006), переводы, промокоды, админ-роуты (S5-F10
 * whitelist модулей, S5-F13 пагинация жалоб, S5-F07 LIKE-экранирование),
 * рубильник readonly для рынка (F-022).
 *
 * Важно: админ-роуты API авторизуются НЕ через ADMIN_KEY (он только для
 * /api/bootstrap в index.ts), а через initData + роль аккаунта (withAdmin).
 */

const TOKEN = "123456:TESTTOKEN";
const caps = { capMonth: 100000, capDay: 100000, capSeason: 100000 };

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(7);
  const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 501, nick: "Owner", tgUsername: "ow" }, T0);
  await setRole(sql, owner.id, owner.id, "owner", 0, T0);
  const admin = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 502, nick: "Admin", tgUsername: "ad" }, T0);
  await setRole(sql, owner.id, admin.id, "admin", 0, T0);
  const user = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 503, nick: "User", tgUsername: "us" }, T0);
  const flags = memFlagStore();
  const api = buildApi({ sql, flags, settings: { ...DEFAULT_SETTINGS }, rand, botToken: TOKEN, botUsername: "test_bot", buildVersion: "deadbee" });
  return { sql, flags, api, owner, admin, user };
}

async function initDataFor(tgId: number, token = TOKEN): Promise<string> {
  // auth_date — реальное время: роуты сверяют свежесть с nowSec() (Date.now).
  return signInitData({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: tgId, first_name: "x" }) }, token);
}

async function call(
  api: ReturnType<typeof buildApi>,
  tgId: number | null,
  path: string,
  method: "GET" | "POST" | "DELETE" = "GET",
  body?: unknown,
  rawInitData?: string,
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (rawInitData !== undefined) headers["X-Init-Data"] = rawInitData;
  else if (tgId !== null) headers["X-Init-Data"] = await initDataFor(tgId);
  return api.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

const tg = (acc: { tg_id: number | null }): number => acc.tg_id!;

/** res.json() типизирован как unknown — поле error читаем через этот хелпер. */
const errOf = (body: unknown): string => (body as { error?: string } | null)?.error ?? "";

// Нотификаторы (telegramCreditNotifier/telegramAdminNotifier) ходят настоящим
// fetch на api.telegram.org — в тестах сети быть не должно.
beforeEach(() => {
  vi.stubGlobal("fetch", async () => new Response('{"ok":true,"result":{}}', { status: 200 }));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

// --- аутентификация ---

describe("buildApi: аутентификация", () => {
  it("без initData пользовательский роут — 401", async () => {
    const { api } = await setup();
    const res = await call(api, null, "/api/me");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Нет initData" });
  });

  it("без initData админ-роут — тоже 401 (auth раньше проверки роли)", async () => {
    const { api } = await setup();
    const res = await call(api, null, "/api/admin/reports");
    expect(res.status).toBe(401);
  });

  it("F-005: битый percent-encoding в X-Init-Data — 401, не 500", async () => {
    const { api } = await setup();
    const res = await call(api, null, "/api/me", "GET", undefined, "user=%E0%A4%A&hash=abc");
    expect(res.status).toBe(401);
    expect(errOf(await res.json())).toBe("Битый initData");
  });

  it("F-005: %zz без пары = — 401, не 500", async () => {
    const { api } = await setup();
    const res = await call(api, null, "/api/me", "GET", undefined, "%zz");
    expect(res.status).toBe(401);
  });

  it("F-005: битая подпись (подписано другим токеном) — 401", async () => {
    const { api } = await setup();
    const forged = await initDataFor(503, "999:WRONGTOKEN");
    const res = await call(api, null, "/api/me", "GET", undefined, forged);
    expect(res.status).toBe(401);
    expect(errOf(await res.json())).toBe("Подпись не совпадает");
  });

  it("валидная подпись, но незарегистрированный tg_id — 403", async () => {
    const { api } = await setup();
    const res = await call(api, 999999, "/api/me");
    expect(res.status).toBe(403);
  });

  it("обычный участник на админ-роуте — 403", async () => {
    const { api, user } = await setup();
    const res = await call(api, tg(user), "/api/admin/reports");
    expect(res.status).toBe(403);
  });

  it("/api/me с валидным initData — профиль и баланс", async () => {
    const { api, user } = await setup();
    const res = await call(api, tg(user), "/api/me");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { login: string; balance: number };
    expect(body.login).toBe(user.login);
    expect(body.balance).toBe(0);
  });

  it("/api/flags без initData — 401, с initData — 8 флагов", async () => {
    const { api, user } = await setup();
    expect((await call(api, null, "/api/flags")).status).toBe(401);
    const res = await call(api, tg(user), "/api/flags");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { flags: Record<string, boolean> };
    expect(Object.keys(body.flags)).toHaveLength(8);
  });
});

// --- /api/profiles/:id (F-006) ---

describe("buildApi: GET /api/profiles/:id", () => {
  it("нечисловый id — 404 (intParam), а не 500", async () => {
    const { api, user } = await setup();
    const res = await call(api, tg(user), "/api/profiles/abc");
    expect(res.status).toBe(404);
    expect(errOf(await res.json())).toBe("Некорректный идентификатор");
  });

  it("id <= 0 — 404", async () => {
    const { api, user } = await setup();
    expect((await call(api, tg(user), "/api/profiles/0")).status).toBe(404);
    expect((await call(api, tg(user), "/api/profiles/-5")).status).toBe(404);
  });

  it("несуществующий id — 404 'Участник не найден'", async () => {
    const { api, user } = await setup();
    const res = await call(api, tg(user), "/api/profiles/987654");
    expect(res.status).toBe(404);
    expect(errOf(await res.json())).toBe("Участник не найден");
  });

  it("существующий id — профиль с репутациями", async () => {
    const { api, user, admin } = await setup();
    const res = await call(api, tg(user), `/api/profiles/${admin.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: number; role: string; school_reputation: { average: number | null; count: number }; completed_orders: number };
    expect(body.id).toBe(admin.id);
    expect(body.role).toBe("admin");
    expect(body.school_reputation).toEqual({ average: null, count: 0 });
    expect(body.completed_orders).toBe(0);
  });
});

// --- /api/transfer ---

describe("buildApi: POST /api/transfer", () => {
  it("нецелая сумма — 400", async () => {
    const { api, user, admin } = await setup();
    const res = await call(api, tg(user), "/api/transfer", "POST", { login: admin.login, amount: 1.5 });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toContain("целое не меньше");
  });

  it("сумма <= 0 — 400", async () => {
    const { api, user, admin } = await setup();
    const res = await call(api, tg(user), "/api/transfer", "POST", { login: admin.login, amount: 0 });
    expect(res.status).toBe(400);
  });

  it("перевод самому себе — 400", async () => {
    const { sql, api, user } = await setup();
    await accrue(sql, caps, { toId: user.id, amount: 100, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed-self" }, T0);
    const res = await call(api, tg(user), "/api/transfer", "POST", { login: user.login, amount: 10 });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toBe("Нельзя перевести самому себе");
    expect(await balanceOf(sql, user.id)).toBe(100);
  });

  it("недостаточно средств — 400 'Недостаточно витов' (триггер БД, не 500)", async () => {
    const { api, user, admin } = await setup();
    const res = await call(api, tg(user), "/api/transfer", "POST", { login: admin.login, amount: 100 });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toBe("Недостаточно витов");
  });

  it("несуществующий получатель — 400", async () => {
    const { sql, api, user } = await setup();
    await accrue(sql, caps, { toId: user.id, amount: 100, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed-x" }, T0);
    const res = await call(api, tg(user), "/api/transfer", "POST", { login: "NOPE99", amount: 10 });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toBe("Получатель не найден");
  });

  it("флаг transfers выключен — 400, деньги на месте", async () => {
    const { sql, flags, api, user, admin } = await setup();
    await accrue(sql, caps, { toId: user.id, amount: 100, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed-off" }, T0);
    await flags.put("flag:transfers", "1");
    const res = await call(api, tg(user), "/api/transfer", "POST", { login: admin.login, amount: 10 });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toContain("Переводы временно отключены");
    expect(await balanceOf(sql, user.id)).toBe(100);
  });

  it("успешный перевод: баланс отправителя уменьшается, получателя растёт", async () => {
    const { sql, api, user, admin } = await setup();
    await accrue(sql, caps, { toId: user.id, amount: 100, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed-ok" }, T0);
    const res = await call(api, tg(user), "/api/transfer", "POST", { login: admin.login, amount: 30 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, balance: 70 });
    expect(await balanceOf(sql, user.id)).toBe(70);
    expect(await balanceOf(sql, admin.id)).toBe(30);
  });
});

// --- /api/promo ---

describe("buildApi: POST /api/promo", () => {
  it("несуществующий код — 400 'Код исчерпан, истёк или не существует'", async () => {
    const { api, user } = await setup();
    const res = await call(api, tg(user), "/api/promo", "POST", { code: "NOSUCHCODE" });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toBe("Код исчерпан, истёк или не существует");
  });

  it("флаг promo выключен — 400", async () => {
    const { flags, api, user } = await setup();
    await flags.put("flag:promo", "1");
    const res = await call(api, tg(user), "/api/promo", "POST", { code: "AAAA1111" });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toBe("Активация кодов временно отключена");
  });

  it("активация существующего кода: старый участник получает qrOldPercent", async () => {
    const { sql, api, user } = await setup();
    // Код создаётся с РЕАЛЬНЫМ ts: expires_at = now + hours, иначе он уже истёк.
    const now = Math.floor(Date.now() / 1000);
    const row = await createCode(sql, seededRand(21), { kind: "promo", value: 100, maxActivations: 3, hours: 24, label: null, createdBy: user.id }, now);
    const res = await call(api, tg(user), "/api/promo", "POST", { code: row.code });
    expect(res.status).toBe(200);
    // Аккаунт создан в T0 (далеко в прошлом) — не «новый»: 65% от номинала.
    expect(await res.json()).toEqual({ ok: true, amount: 65 });
    expect(await balanceOf(sql, user.id)).toBe(65);
  });

  it("вторая активация того же кода тем же участником — 400", async () => {
    const { sql, api, user } = await setup();
    const now = Math.floor(Date.now() / 1000);
    const row = await createCode(sql, seededRand(22), { kind: "promo", value: 100, maxActivations: 3, hours: 24, label: null, createdBy: user.id }, now);
    expect((await call(api, tg(user), "/api/promo", "POST", { code: row.code })).status).toBe(200);
    const res = await call(api, tg(user), "/api/promo", "POST", { code: row.code });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toBe("Этот код уже активирован вами");
  });
});

// --- /api/admin/flags (S5-F10) ---

describe("buildApi: POST /api/admin/flags", () => {
  it("неизвестный модуль — 400, flag-ключ не создаётся (S5-F10)", async () => {
    const { flags, api, owner } = await setup();
    const res = await call(api, tg(owner), "/api/admin/flags", "POST", { module: "not-a-module", on: true });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toBe("Неизвестный модуль");
    expect(await flags.list("flag:")).toEqual([]);
  });

  it("админ не управляет модулями — 400 'только владелец'", async () => {
    const { api, admin } = await setup();
    const res = await call(api, tg(admin), "/api/admin/flags", "POST", { module: "market", on: true });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toBe("Модулями управляет только владелец");
  });

  it("владелец выключает и включает модуль: флаг ставится, аудит пишется", async () => {
    const { sql, flags, api, owner } = await setup();
    const off = await call(api, tg(owner), "/api/admin/flags", "POST", { module: "market", on: true });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ ok: true });
    expect(await flags.get("flag:market")).toBe("1");
    const audits = await sql.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action LIKE 'module_%' ORDER BY id");
    expect(audits[0]).toEqual({ action: "module_disable", detail: "flag=market" });

    const on = await call(api, tg(owner), "/api/admin/flags", "POST", { module: "market", on: false });
    expect(on.status).toBe(200);
    expect(await flags.get("flag:market")).toBeNull();
    const audits2 = await sql.all<{ action: string }>("SELECT action FROM audit_log WHERE action = 'module_enable'");
    expect(audits2).toHaveLength(1);
  });

  it("дежурный (is_duty=1, роль user) дёргает рубильник readonly через API — как в боте /repair", async () => {
    const { sql, flags, api, owner, user } = await setup();
    await setRole(sql, owner.id, user.id, "user", 1, T0); // дежурный
    const on = await call(api, tg(user), "/api/admin/flags", "POST", { module: "readonly", on: true });
    expect(on.status).toBe(200);
    expect(await flags.get("flag:readonly")).toBe("1");
    const audits = await sql.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action LIKE 'repair_%' ORDER BY id");
    expect(audits[0]).toEqual({ action: "repair_on", detail: "flag=readonly" });

    const off = await call(api, tg(user), "/api/admin/flags", "POST", { module: "readonly", on: false });
    expect(off.status).toBe(200);
    expect(await flags.get("flag:readonly")).toBeNull();
  });

  it("дежурный не управляет прочими модулями — 400", async () => {
    const { sql, api, owner, user } = await setup();
    await setRole(sql, owner.id, user.id, "user", 1, T0);
    const res = await call(api, tg(user), "/api/admin/flags", "POST", { module: "market", on: true });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toBe("Модулями управляет только владелец");
  });

  it("обычный участник (не дежурный) не дёргает readonly — 400", async () => {
    const { api, user } = await setup();
    const res = await call(api, tg(user), "/api/admin/flags", "POST", { module: "readonly", on: true });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toBe("Рубильник доступен владельцу и дежурному");
  });
});

// --- /api/admin/reports (S5-F13) ---

describe("buildApi: GET /api/admin/reports — пагинация", () => {
  it("page/pageSize работают: страница 2 отличается от страницы 1", async () => {
    const { sql, api, admin, user } = await setup();
    for (let i = 0; i < 12; i++) {
      await createReport(sql, { accountId: user.id, tag: "ошибка", text: `жалоба ${i}`, refKind: null, refId: null }, T0 + i);
    }
    const p1 = await call(api, tg(admin), "/api/admin/reports?page=0&pageSize=5");
    expect(p1.status).toBe(200);
    const items1 = ((await p1.json()) as { items: Array<{ id: number }> }).items;
    expect(items1).toHaveLength(5);

    const p2 = await call(api, tg(admin), "/api/admin/reports?page=1&pageSize=5");
    const items2 = ((await p2.json()) as { items: Array<{ id: number }> }).items;
    expect(items2).toHaveLength(5);
    expect(items2.map((r) => r.id)).not.toEqual(items1.map((r) => r.id));
    // ORDER BY id DESC: первая страница — самые свежие.
    expect(items1[0]!.id).toBeGreaterThan(items2[0]!.id);
  });

  it("битые page/pageSize не роняют роут: дефолты page=0, pageSize=10", async () => {
    const { sql, api, admin, user } = await setup();
    for (let i = 0; i < 12; i++) {
      await createReport(sql, { accountId: user.id, tag: "другое", text: null, refKind: null, refId: null }, T0 + i);
    }
    const res = await call(api, tg(admin), "/api/admin/reports?page=abc&pageSize=zzz");
    expect(res.status).toBe(200);
    const items = ((await res.json()) as { items: unknown[] }).items;
    expect(items).toHaveLength(10);
  });

  it("фильтр tag сужает выдачу", async () => {
    const { sql, api, admin, user } = await setup();
    await createReport(sql, { accountId: user.id, tag: "перевод", text: null, refKind: null, refId: null }, T0);
    await createReport(sql, { accountId: user.id, tag: "ошибка", text: null, refKind: null, refId: null }, T0 + 1);
    const res = await call(api, tg(admin), "/api/admin/reports?tag=" + encodeURIComponent("перевод"));
    expect(res.status).toBe(200);
    const items = ((await res.json()) as { items: Array<{ tag: string }> }).items;
    expect(items).toHaveLength(1);
    expect(items[0]!.tag).toBe("перевод");
  });
});

// --- /api/admin/search (S5-F07) ---

describe("buildApi: GET /api/admin/search — LIKE-экранирование", () => {
  it("запрос '%' не отдаёт всех участников", async () => {
    const { api, admin } = await setup();
    const res = await call(api, tg(admin), "/api/admin/search?q=%25");
    expect(res.status).toBe(200);
    const items = ((await res.json()) as { items: unknown[] }).items;
    expect(items).toEqual([]);
  });

  it("запрос '_' не отдаёт всех участников", async () => {
    const { api, admin } = await setup();
    const res = await call(api, tg(admin), "/api/admin/search?q=_");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items).toEqual([]);
  });

  it("обычный поиск по подстроке ника работает; пустой q — пустой список", async () => {
    const { api, admin } = await setup();
    // Поиск по подстроке ника: nick админа — "Admin".
    const res = await call(api, tg(admin), "/api/admin/search?q=Admi");
    expect(res.status).toBe(200);
    const items = ((await res.json()) as { items: Array<{ id: number; login: string }> }).items;
    expect(items.some((r) => r.id === admin.id)).toBe(true);

    const empty = await call(api, tg(admin), "/api/admin/search?q=");
    expect(((await empty.json()) as { items: unknown[] }).items).toEqual([]);
  });

  it("ник с литеральным '%' находится только точным совпадением", async () => {
    const { sql, api, admin } = await setup();
    await sql.run("UPDATE accounts SET nick = ? WHERE id = ?", "100%качество", admin.id);
    const hit = await call(api, tg(admin), "/api/admin/search?q=" + encodeURIComponent("100%"));
    const items = ((await hit.json()) as { items: Array<{ id: number }> }).items;
    expect(items.map((r) => r.id)).toEqual([admin.id]);
  });
});

// --- рынок и readonly (F-022) ---

describe("buildApi: рубильник readonly для рынка (F-022)", () => {
  it("readonly выключает создание лота — 400 с текстом техработ", async () => {
    const { flags, api, user } = await setup();
    await flags.put("flag:readonly", "1");
    const res = await call(api, tg(user), "/api/market/lots", "POST", { title: "Услуга", description: "Описание", price: 50 });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toBe("Рынок временно отключён: идут технические работы");
  });

  it("readonly выключает отклик на лот — 400", async () => {
    const { flags, api, user } = await setup();
    await flags.put("flag:readonly", "1");
    const res = await call(api, tg(user), "/api/market/lots/1/apply", "POST");
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toContain("Рынок временно отключён");
  });

  it("отдельный флаг market тоже останавливает пользовательские операции", async () => {
    const { flags, api, user } = await setup();
    await flags.put("flag:market", "1");
    const res = await call(api, tg(user), "/api/market/lots", "POST", { title: "Услуга", description: "Описание", price: 50 });
    expect(res.status).toBe(400);
  });

  it("админ-роуты рынка НЕ гейтятся флагом market (модерация работает при рубильнике)", async () => {
    const { flags, api, admin } = await setup();
    await flags.put("flag:market", "1");
    const res = await call(api, tg(admin), "/api/admin/market/lots");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items).toEqual([]);
  });

  it("GET /api/market/lots (чтение) при readonly — 200: список лотов флаг не проверяет", async () => {
    // Фиксируем текущую семантику: assertMarketOn стоит только на денежных операциях.
    const { flags, api, user } = await setup();
    await flags.put("flag:readonly", "1");
    const res = await call(api, tg(user), "/api/market/lots");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items).toEqual([]);
  });

  it("валидное создание лота без рубильника — ok, модерация pending", async () => {
    const { api, user } = await setup();
    const res = await call(api, tg(user), "/api/market/lots", "POST", { title: "Полив цветов", description: "Каждую неделю", price: 50, kind: "want" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; id: number; moderation_status: string };
    expect(body.ok).toBe(true);
    expect(body.moderation_status).toBe("pending");
  });

  it("нечисловый :id в market-роуте — 404 (intParam), а не 500", async () => {
    const { api, user } = await setup();
    const res = await call(api, tg(user), "/api/market/lots/abc/apply", "POST");
    expect(res.status).toBe(404);
  });
});

// --- прочее ---

describe("buildApi: мелочи покрытия", () => {
  it("POST без JSON-тела не роняет роут (readBody → {}): /api/promo с пустым телом — 400", async () => {
    const { api, user } = await setup();
    const initData = await initDataFor(tg(user));
    const res = await api.request("/api/promo", { method: "POST", headers: { "X-Init-Data": initData, "content-type": "text/plain" }, body: "не json" });
    expect(res.status).toBe(400);
    expect(errOf(await res.json())).toBe("Код исчерпан, истёк или не существует");
  });

  it("просроченная initData на денежном роуте — 401 (FRESH_SEC)", async () => {
    const { api, user, admin } = await setup();
    const stale = await signInitData(
      { auth_date: String(Math.floor(Date.now() / 1000) - 7200), user: JSON.stringify({ id: tg(user), first_name: "x" }) },
      TOKEN,
    );
    const res = await call(api, null, "/api/transfer", "POST", { login: admin.login, amount: 5 }, stale);
    expect(res.status).toBe(401);
    expect(errOf(await res.json())).toBe("initData просрочена");
  });

  it("просроченная initData на НЕденежном роуте проходит (maxAge 24ч)", async () => {
    const { api, user } = await setup();
    const stale = await signInitData(
      { auth_date: String(Math.floor(Date.now() / 1000) - 7200), user: JSON.stringify({ id: tg(user), first_name: "x" }) },
      TOKEN,
    );
    const res = await call(api, null, "/api/me", "GET", undefined, stale);
    expect(res.status).toBe(200);
  });

  it("GET /api/history — список операций участника", async () => {
    const { sql, api, user } = await setup();
    await accrue(sql, caps, { toId: user.id, amount: 10, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed-hist" }, T0);
    const res = await call(api, tg(user), "/api/history");
    expect(res.status).toBe(200);
    const items = ((await res.json()) as { items: Array<{ amount: number; direction: string }> }).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ amount: 10, direction: "in" });
  });

  it("несуществующий аккаунт с deleted_at — 403 на любой роут", async () => {
    const { sql, api } = await setup();
    const ghost = await register(sql, DEFAULT_SETTINGS, seededRand(33), { tgId: 555, nick: "Ghost", tgUsername: "gh" }, T0);
    await sql.run("UPDATE accounts SET deleted_at = ? WHERE id = ?", T0 + 1, ghost.id);
    const res = await call(api, tg(ghost as AccountRow), "/api/me");
    expect(res.status).toBe(403);
    expect(errOf(await res.json())).toBe("Участник не зарегистрирован или удалён");
  });

  it("api-объект не обрабатывает /api/bootstrap и /webhook/telegram — они живут в index.ts (404 hono)", async () => {
    const { api } = await setup();
    const res = await api.request("/api/bootstrap", { method: "POST" });
    expect(res.status).toBe(404);
  });
});
