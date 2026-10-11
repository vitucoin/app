import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { ensureSystemAccounts, register, setRole } from "../src/domain/accounts";
import { assertOwner, assertModerator, canRepair, isModerator, canUseTestGrant } from "../src/domain/roles";
import { DomainError } from "../src/types";
import { DEFAULT_SETTINGS } from "../src/settings";
import { memFlagStore } from "../src/flags";
import { buildApi } from "../src/api";
import { signInitData } from "../src/auth/initdata";
import { balanceOf } from "../src/domain/accounts";

const TOKEN = "123456:TESTTOKEN";

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(5);
  const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "O", tgUsername: "o" }, T0);
  await setRole(sql, owner.id, owner.id, "owner", 0, T0);
  const ownerRow = (await sql.all("SELECT * FROM accounts WHERE id = ?", owner.id))[0] as unknown as typeof owner;
  const admin = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 8, nick: "M", tgUsername: "m" }, T0);
  await setRole(sql, ownerRow.id, admin.id, "admin", 0, T0);
  const adminRow = (await sql.all("SELECT * FROM accounts WHERE id = ?", admin.id))[0] as unknown as typeof admin;
  const user = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1, nick: "U", tgUsername: "u" }, T0);
  const api = buildApi({ sql, flags: memFlagStore(), settings: { ...DEFAULT_SETTINGS }, rand, botToken: TOKEN });
  return { sql, owner: ownerRow, admin: adminRow, user, api };
}

async function asUser(api: ReturnType<typeof buildApi>, tgId: number, path: string, method: "GET" | "POST" = "GET", body?: unknown) {
  // auth_date — реальное время: verifyInitData сверяет свежесть с Date.now()
  const raw = await signInitData({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: tgId, first_name: "x" }) }, TOKEN);
  return api.request(path, {
    method,
    headers: { "X-Init-Data": raw, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** В initData Telegram кладёт tg_id, а не внутренний id счёта. */
const tg = (acc: { tg_id: number | null }): number => acc.tg_id!;

describe("роли на границе API", () => {
  it("админ не может начислить виты: /api/admin/grant → 403", async () => {
    const { sql, api, admin, user } = await setup();
    const r = await asUser(api, tg(admin), "/api/admin/grant", "POST", { login: user.login, amount: 100, reason: "хочу" });
    expect(r.status).toBe(403);
    expect(await balanceOf(sql, user.id)).toBe(0);
  });

  it("админ не может корректировать: /api/admin/correct → 403", async () => {
    const { api, admin, user } = await setup();
    const r = await asUser(api, tg(admin), "/api/admin/correct", "POST", { login: user.login, amount: 50, reason: "x" });
    expect(r.status).toBe(403);
  });

  it("владелец начисляет: /api/admin/grant → 200 и баланс растёт", async () => {
    const { sql, api, owner, user } = await setup();
    const r = await asUser(api, tg(owner), "/api/admin/grant", "POST", { login: user.login, amount: 100, reason: "старт сезона" });
    expect(r.status).toBe(200);
    expect(await balanceOf(sql, user.id)).toBe(100);
  });

  it("админ может создать promo-код, но не может сделать ручное начисление", async () => {
    const { sql, api, admin, user } = await setup();
    const code = await asUser(api, tg(admin), "/api/admin/codes", "POST", { kind: "promo", value: 25, max_activations: 2, hours: 4, label: "квиз" });
    expect(code.status).toBe(200);
    const body = await code.json() as { code: string };
    expect(body.code).toMatch(/^[A-Z0-9]{8}$/);
    const grant = await asUser(api, tg(admin), "/api/admin/grant", "POST", { login: user.login, amount: 25, reason: "ручное" });
    expect(grant.status).toBe(403);
  });

  it("админ может создать QR-код без внешнего QR-сервиса", async () => {
    const { api, admin } = await setup();
    const response = await asUser(api, tg(admin), "/api/admin/codes", "POST", { kind: "qr", value: 25, max_activations: 2, hours: 4, label: "стенд" });
    expect(response.status).toBe(200);
    const body = await response.json() as { link: string; qr_svg: string };
    expect(body.link).toContain("https://t.me/");
    expect(body.qr_svg).toContain("<svg");
    expect(body.qr_svg).toContain("<path");
  });

  it("обычный участник не видит админку: 403", async () => {
    const { api, user } = await setup();
    const r = await asUser(api, tg(user), "/api/admin/reports");
    expect(r.status).toBe(403);
  });

  it("без initData — 401, с подделанной подписью — 401", async () => {
    const { api } = await setup();
    const noAuth = await api.request("/api/me");
    expect(noAuth.status).toBe(401);
    const raw = await signInitData({ auth_date: String(T0), user: JSON.stringify({ id: 1 }) }, "999:WRONG");
    const bad = await api.request("/api/me", { headers: { "X-Init-Data": raw } });
    expect(bad.status).toBe(401);
  });
});

describe("роли как функции", () => {
  it("владелец определяется по фиксированному Telegram ID", async () => {
    const sql = makeSql();
    const owner = await register(sql, DEFAULT_SETTINGS, seededRand(3), { tgId: 673947355, nick: "Ilya", tgUsername: "ilya" }, T0);
    expect(owner.role).toBe("owner");
  });

  it("произвольное начисление разрешено только owner тестового бота", () => {
    expect(canUseTestGrant({ role: "owner" } as never, true)).toBe(true);
    expect(canUseTestGrant({ role: "owner" } as never, false)).toBe(false);
    expect(canUseTestGrant({ role: "admin" } as never, true)).toBe(false);
  });

  it("дежурный умеет только рубильник", async () => {
    const { sql, owner, user } = await setup();
    await setRole(sql, owner.id, user.id, "user", 1, T0);
    const duty = (await sql.all<{ role: string; is_duty: number }>("SELECT role, is_duty FROM accounts WHERE id = ?", user.id))[0]!;
    expect(canRepair(duty as never)).toBe(true);
    expect(isModerator(duty as never)).toBe(false);
    expect(() => assertOwner(duty as never)).toThrow();
    expect(() => assertModerator(duty as never)).toThrow();
  });

  it("owner проходит все проверки", async () => {
    const { owner } = await setup();
    expect(assertOwner(owner)).toBe(owner);
    expect(assertModerator(owner)).toBe(owner);
    expect(canRepair(owner)).toBe(true);
  });

  it("назначение админа пишет аудит", async () => {
    const { sql, owner, user } = await setup();
    await setRole(sql, owner.id, user.id, "admin", 0, T0);
    const rows = await sql.all<{ action: string; detail: string }>(
      "SELECT action, detail FROM audit_log WHERE action = 'role_grant' AND target_id = ?",
      user.id,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).toContain("role=admin");
  });

  it("DomainError на попытку выдать owner-права мимо setRole", () => {
    expect(() => assertOwner(null)).toThrow(DomainError);
  });
});
