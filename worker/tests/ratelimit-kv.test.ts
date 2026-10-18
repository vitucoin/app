import { describe, expect, it } from "vitest";
import { kvFlagStore, isModuleOn } from "../src/flags";
import type { RateLimits } from "../src/ratelimit";
import { checkTransferRate, registerTransfer } from "../src/ratelimit";
import { makeFakeKv, T0 } from "./harness";

/** Часы с ручным переводом: и для фейкового KV, и для kvFlagStore. */
function makeEnv(startSec = T0) {
  let nowSec = startSec;
  const now = () => nowSec;
  const kv = makeFakeKv(now);
  const store = kvFlagStore(kv, now);
  return { kv, store, now, advance: (sec: number) => { nowSec += sec; } };
}

const limits = (over: Partial<RateLimits> = {}): RateLimits => ({
  transferPerHour: 3,
  transferSameRecipientSec: 60,
  floodTransfersPerMin: 100,
  repairTimeoutMinutes: 30,
  ...over,
});

describe("kvFlagStore: упаковка значения (регрессия F-003)", () => {
  it("roundtrip: значение сохраняется, а не теряется", async () => {
    const { store } = makeEnv();
    await store.put("rl:tr:1:100", "2", 7200);
    expect(await store.get("rl:tr:1:100")).toBe("2");
  });

  it("значение со знаком | читается целиком", async () => {
    const { store } = makeEnv();
    await store.put("k", "a|b", 60);
    expect(await store.get("k")).toBe("a|b");
  });

  it("после истечения TTL get возвращает null", async () => {
    const { store, advance } = makeEnv();
    await store.put("k", "1", 60);
    expect(await store.get("k")).toBe("1");
    advance(61);
    expect(await store.get("k")).toBeNull();
  });

  it("legacy-формат 1|<exp> читается как единица или null", async () => {
    const { kv, store } = makeEnv();
    await kv.put("legacy:future", `1|${T0 + 600}`);
    await kv.put("legacy:past", `1|${T0 - 600}`);
    expect(await store.get("legacy:future")).toBe("1");
    expect(await store.get("legacy:past")).toBeNull();
  });

  it("постоянный ключ (без ttl) живёт и читается", async () => {
    const { store, advance } = makeEnv();
    await store.put("perm", "значение");
    advance(10_000_000);
    expect(await store.get("perm")).toBe("значение");
  });

  it("физический TTL передаётся в KV и не меньше 60 с", async () => {
    const puts: Array<{ key: string; value: string; options?: { expirationTtl?: number } }> = [];
    const kv = {
      async put(key: string, value: string, options?: { expirationTtl?: number }) {
        puts.push({ key, value, options });
      },
    } as unknown as KVNamespace;
    const store = kvFlagStore(kv, () => T0);
    await store.put("a", "1", 7200);
    await store.put("b", "1", 10); // меньше минимума KV — округляется до 60
    await store.put("c", "1"); // постоянный — без expirationTtl
    expect(puts[0]!.options?.expirationTtl).toBe(7200);
    expect(puts[1]!.options?.expirationTtl).toBe(60);
    expect(puts[2]!.options).toBeUndefined();
  });
});

describe("частотные лимиты переводов на kvFlagStore", () => {
  it("почасовой лимит: три перевода проходят, четвёртый блокируется", async () => {
    const { store } = makeEnv();
    const lim = limits({ transferPerHour: 3 });
    for (let i = 0; i < 3; i++) {
      const check = await checkTransferRate(store, lim, 1, 100 + i, T0 + i);
      expect(check.ok).toBe(true);
      await registerTransfer(store, lim, 1, 100 + i, T0 + i);
    }
    const fourth = await checkTransferRate(store, lim, 1, 200, T0 + 3);
    expect(fourth.ok).toBe(false);
    if (!fourth.ok) expect(fourth.reason).toContain("за час");
  });

  it("парный лимит: повтор тому же получателю сразу — блокируется", async () => {
    const { store } = makeEnv();
    const lim = limits();
    await registerTransfer(store, lim, 1, 5, T0);
    const again = await checkTransferRate(store, lim, 1, 5, T0 + 1);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.reason).toContain("раза в минуту");
  });

  it("флуд-рубильник: превышение в минуту глушит модуль переводов", async () => {
    const { store } = makeEnv();
    const lim = limits({ floodTransfersPerMin: 2 });
    // Один часовой интервал (T0 и T0+1 — одна минута), разные получатели.
    await registerTransfer(store, lim, 1, 10, T0);
    await registerTransfer(store, lim, 2, 11, T0 + 1);
    const third = await checkTransferRate(store, lim, 3, 12, T0 + 2);
    expect(third.ok).toBe(false);
    if (!third.ok) expect(third.reason).toContain("приостановлены");
    expect(await isModuleOn(store, "transfers")).toBe(false);
  });
});
