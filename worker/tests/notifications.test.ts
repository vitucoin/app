import { describe, it, expect, afterEach, vi } from "vitest";
import { telegramCreditNotifier } from "../src/notifications";
import { makeSql, T0 } from "./harness";

const TOKEN = "123456:test-bot-token";

/** Аккаунт с tg_id и балансом — как после настоящего зачисления. */
async function seed(sql: ReturnType<typeof makeSql>) {
  await sql.run("INSERT INTO accounts (id, kind, tg_id, login, role, created_at) VALUES (1, 'user', 777, 'tester', 'user', ?)", T0);
  await sql.run("INSERT INTO accounts (id, kind, tg_id, login, role, created_at) VALUES (2, 'user', 888, 'sender', 'user', ?)", T0);
  await sql.run("INSERT INTO balances (account_id, balance, updated_at) VALUES (1, 500, ?)", T0);
}

type FetchCall = { url: string; body: string };
const calls: FetchCall[] = [];

function stubFetch(impl: (url: string, init: RequestInit) => Promise<Response> | Response) {
  calls.length = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: String(init.body) });
    return impl(url, init);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("telegramCreditNotifier", () => {
  it("обрыв сети (fetch бросает TypeError) — резолвится, не пробрасывает", async () => {
    const sql = makeSql();
    await seed(sql);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    stubFetch(() => {
      throw new TypeError("terminated");
    });

    const notifier = telegramCreditNotifier(sql, TOKEN);
    await expect(
      notifier({ accountId: 1, amount: 100, reason: "перевод", fromId: 2 }),
    ).resolves.toBeUndefined();
    // В лог попала ошибка сети, но не токен бота.
    const logged = errSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("telegram notification failed");
    expect(logged).not.toContain(TOKEN);
  });

  it("ответ !ok (403) — резолвится, статус в логе", async () => {
    const sql = makeSql();
    await seed(sql);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    stubFetch(() => new Response("{}", { status: 403 }));

    const notifier = telegramCreditNotifier(sql, TOKEN);
    await expect(
      notifier({ accountId: 1, amount: 100, reason: "перевод", fromId: 2 }),
    ).resolves.toBeUndefined();
    expect(errSpy.mock.calls.flat().join(" ")).toContain("403");
  });

  it("успешный ответ — резолвится, тело запроса содержит chat_id получателя", async () => {
    const sql = makeSql();
    await seed(sql);
    stubFetch(() => new Response('{"ok":true}', { status: 200 }));

    const notifier = telegramCreditNotifier(sql, TOKEN);
    await expect(
      notifier({ accountId: 1, amount: 100, reason: "перевод", fromId: 2 }),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    const body = JSON.parse(calls[0]!.body);
    expect(body.chat_id).toBe(777);
    expect(body.text).toContain("Баланс");
  });

  it("без tg_id — fetch не вызывается", async () => {
    const sql = makeSql();
    await sql.run("INSERT INTO accounts (id, kind, login, role, created_at) VALUES (3, 'user', 'ghost', 'user', ?)", T0);
    stubFetch(() => new Response('{"ok":true}', { status: 200 }));

    const notifier = telegramCreditNotifier(sql, TOKEN);
    await expect(notifier({ accountId: 3, amount: 10, reason: "начисление" })).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});
