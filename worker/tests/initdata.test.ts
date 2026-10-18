import { describe, it, expect } from "vitest";
import { parseInitData, signInitData, verifyInitData } from "../src/auth/initdata";
import { T0 } from "./harness";

// Токен произвольный, тестовый — не имеет отношения к проду.
const TOKEN = "123456:test-bot-token";
const USER_JSON = JSON.stringify({ id: 42, first_name: "Тест", username: "tester" });

describe("parseInitData", () => {
  it("валидная строка разбирается в объект", () => {
    const parsed = parseInitData("user=%7B%22id%22%3A42%7D&auth_date=100&hash=abc");
    expect(parsed).not.toBeNull();
    expect(parsed!.user).toBe('{"id":42}');
    expect(parsed!.auth_date).toBe("100");
    expect(parsed!.hash).toBe("abc");
  });

  it("битый percent-encoding (обрывок UTF-8) возвращает null, а не бросает", () => {
    expect(() => parseInitData("user=%E0%A4%A&hash=abc")).not.toThrow();
    expect(parseInitData("user=%E0%A4%A&hash=abc")).toBeNull();
  });

  it("некорректная escape-последовательность %zz возвращает null", () => {
    expect(parseInitData("user=%zz&hash=abc")).toBeNull();
  });

  it("пары без = пропускаются, пустая строка — пустой объект", () => {
    expect(parseInitData("")).toEqual({});
    expect(parseInitData("%zz")).toEqual({});
  });
});

describe("verifyInitData", () => {
  it("roundtrip: подписанная строка принимается", async () => {
    const signed = await signInitData({ user: USER_JSON, auth_date: String(T0) }, TOKEN);
    const res = await verifyInitData(signed, TOKEN, T0);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.user.id).toBe(42);
      expect(res.data.auth_date).toBe(T0);
    }
  });

  it("битый percent-encoding → ok:false 'Битый initData', без исключения", async () => {
    const res = await verifyInitData("user=%E0%A4%A&hash=abc", TOKEN, T0);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("Битый initData");
  });

  it("%zz без пары = → ok:false, не падает", async () => {
    const res = await verifyInitData("%zz", TOKEN, T0);
    expect(res.ok).toBe(false);
  });

  it("просроченная auth_date → ok:false 'initData просрочена'", async () => {
    const signed = await signInitData({ user: USER_JSON, auth_date: String(T0 - 90_000) }, TOKEN);
    const res = await verifyInitData(signed, TOKEN, T0);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("initData просрочена");
  });

  it("подмена user.id без переподписи → ok:false 'Подпись не совпадает'", async () => {
    const signed = await signInitData({ user: USER_JSON, auth_date: String(T0) }, TOKEN);
    const forged = signed.replace(
      `user=${encodeURIComponent(USER_JSON)}`,
      `user=${encodeURIComponent(JSON.stringify({ id: 999, first_name: "Тест", username: "tester" }))}`,
    );
    expect(forged).not.toBe(signed);
    const res = await verifyInitData(forged, TOKEN, T0);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("Подпись не совпадает");
  });

  it("нет hash → ok:false 'Нет подписи'", async () => {
    const res = await verifyInitData(`user=${encodeURIComponent(USER_JSON)}&auth_date=${T0}`, TOKEN, T0);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("Нет подписи");
  });
});
