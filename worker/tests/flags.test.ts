import { describe, expect, it } from "vitest";
import { memFlagStore, isModuleOn, isReadonly, setFlag, allFlags, packFlag, unpackFlag, kvFlagStore, MODULES } from "../src/flags";
import type { FlagStore } from "../src/flags";
import { makeFakeKv, T0 } from "./harness";

describe("аварийный режим", () => {
  it("отключённый модуль блокирует запись, остальные живут", async () => {
    const store = memFlagStore();
    expect(await isModuleOn(store, "transfers")).toBe(true);
    await setFlag(store, "transfers", true, 30);
    expect(await isModuleOn(store, "transfers")).toBe(false);
    expect(await isModuleOn(store, "promo")).toBe(true);
  });

  it("readonly выключает всё сразу", async () => {
    const store = memFlagStore();
    await setFlag(store, "readonly", true, 30);
    expect(await isReadonly(store)).toBe(true);
    expect(await isModuleOn(store, "transfers")).toBe(false);
    expect(await isModuleOn(store, "promo")).toBe(false);
    expect(await isModuleOn(store, "signup")).toBe(false);
  });

  it("снятие флага возвращает модуль", async () => {
    const store = memFlagStore();
    await setFlag(store, "tasks", true, 30);
    expect(await isModuleOn(store, "tasks")).toBe(false);
    await setFlag(store, "tasks", false, 30);
    expect(await isModuleOn(store, "tasks")).toBe(true);
  });

  it("allFlags показывает состояние всех модулей", async () => {
    const store = memFlagStore();
    await setFlag(store, "promo", true, 30);
    const flags = await allFlags(store);
    expect(flags.promo).toBe(true);
    expect(flags.readonly).toBe(false);
    expect(flags.transfers).toBe(false);
  });
});

describe("packFlag/unpackFlag (контракт версии 2)", () => {
  it("с TTL упаковывает значение и сохраняет его при распаковке", () => {
    expect(packFlag("1", 60, T0)).toBe(`2|${T0 + 60}|1`);
    expect(unpackFlag(packFlag("1", 60, T0), T0 + 59)).toBe("1");
  });

  it("без TTL — постоянный ключ формата 0|<значение>", () => {
    expect(packFlag("x", undefined, T0)).toBe("0|x");
    expect(unpackFlag("0|x", T0 + 10_000_000)).toBe("x");
  });

  it("значение может содержать |", () => {
    const packed = packFlag("a|b|c", 120, T0);
    expect(unpackFlag(packed, T0)).toBe("a|b|c");
  });

  it("истёкший ключ версии 2 — null", () => {
    expect(unpackFlag(packFlag("1", 60, T0), T0 + 60)).toBeNull();
    expect(unpackFlag(packFlag("1", 60, T0), T0 + 61)).toBeNull();
  });

  it("битый формат версии 2 (нет второго |) — null", () => {
    expect(unpackFlag(`2|${T0 + 60}`, T0)).toBeNull();
  });

  it("legacy-формат 1|<exp> читается как раньше", () => {
    expect(unpackFlag(`1|${T0 + 60}`, T0)).toBe("1");
    expect(unpackFlag(`1|${T0 - 1}`, T0)).toBeNull();
  });

  it("строка без | возвращается как есть (legacy)", () => {
    expect(unpackFlag("raw", T0)).toBe("raw");
  });
});

describe("параллельные чтения KV (без последовательных round-trip)", () => {
  it("isModuleOn при readonly=1 возвращает false для любого модуля, оба чтения происходят", async () => {
    const base = memFlagStore();
    await setFlag(base, "readonly", true, 30);
    let getCalls = 0;
    const counting: FlagStore = {
      ...base,
      async get(key) {
        getCalls++;
        return base.get(key);
      },
    };
    for (const m of MODULES) expect(await isModuleOn(counting, m)).toBe(false);
    expect(getCalls).toBe(2 * MODULES.length); // readonly и флаг модуля читаются оба
  });

  it("allFlags возвращает все 8 ключей при частично выставленных флагах", async () => {
    const store = memFlagStore();
    await setFlag(store, "tasks", true, 30);
    await setFlag(store, "market", true, 30);
    const flags = await allFlags(store);
    expect(Object.keys(flags).sort()).toEqual(["readonly", ...MODULES].sort());
    expect(flags.tasks).toBe(true);
    expect(flags.market).toBe(true);
    expect(flags.readonly).toBe(false);
    expect(flags.transfers).toBe(false);
    expect(flags.promo).toBe(false);
    expect(flags.reports).toBe(false);
    expect(flags.signup).toBe(false);
    expect(flags.shop).toBe(false);
  });

  it("kvFlagStore.list сохраняет порядок ключей и пропускает истёкшие", async () => {
    const clock = T0;
    const kv = makeFakeKv(() => clock);
    const store = kvFlagStore(kv, () => clock);
    // Порядок вставки намеренно не алфавитный; истёкший ключ — между живыми.
    await kv.put("flag:zzz", packFlag("1", 600, clock));
    await kv.put("flag:expired", packFlag("1", 60, clock - 120)); // срок в прошлом
    await kv.put("flag:aaa", packFlag("1", 600, clock));
    const listed = await store.list("flag:");
    expect(listed.map((x) => x.key)).toEqual(["flag:zzz", "flag:aaa"]);
    expect(listed.every((x) => x.value === "1")).toBe(true);
  });
});
