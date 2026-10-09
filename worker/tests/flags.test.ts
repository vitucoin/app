import { describe, expect, it } from "vitest";
import { memFlagStore, isModuleOn, isReadonly, setFlag, allFlags } from "../src/flags";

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
