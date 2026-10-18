import { describe, expect, it } from "vitest";
import { memFlagStore, isModuleOn, isReadonly, setFlag, allFlags, packFlag, unpackFlag } from "../src/flags";
import { T0 } from "./harness";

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
