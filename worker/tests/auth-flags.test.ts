import { describe, expect, it } from "vitest";
import { signInitData, verifyInitData } from "../src/auth/initdata";
import { makeFakeKv, T0 } from "./harness";
import { kvFlagStore, kvWizardStore, setFlag, isModuleOn, isReadonly } from "../src/flags";

const TOKEN = "123456:TESTTOKEN";

describe("подпись initData", () => {
  it("валидная подпись проходит", async () => {
    const fields = {
      auth_date: String(T0),
      user: JSON.stringify({ id: 777, first_name: "I", username: "i" }),
      query_id: "AAH",
    };
    const raw = await signInitData(fields, TOKEN);
    const v = await verifyInitData(raw, TOKEN, T0 + 60);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.data.user.id).toBe(777);
  });

  it("подделанная подпись отклоняется", async () => {
    const fields = { auth_date: String(T0), user: JSON.stringify({ id: 777 }) };
    const raw = await signInitData(fields, TOKEN);
    const tampered = raw.replace("auth_date=" + T0, "auth_date=" + (T0 + 5));
    const v = await verifyInitData(tampered, TOKEN, T0 + 60);
    expect(v.ok).toBe(false);
  });

  it("подпись чужим токеном отклоняется", async () => {
    const fields = { auth_date: String(T0), user: JSON.stringify({ id: 777 }) };
    const raw = await signInitData(fields, "999:OTHER");
    const v = await verifyInitData(raw, TOKEN, T0 + 60);
    expect(v.ok).toBe(false);
  });

  it("просроченная initData отклоняется", async () => {
    const fields = { auth_date: String(T0 - 200000), user: JSON.stringify({ id: 777 }) };
    const raw = await signInitData(fields, TOKEN);
    const v = await verifyInitData(raw, TOKEN, T0);
    expect(v).toEqual({ ok: false, reason: "initData просрочена" });
  });
});

describe("автоснятие флагов по TTL", () => {
  it("флаг снимается сам по истечении срока", async () => {
    let clock = T0;
    const kv = makeFakeKv(() => clock);
    const store = kvFlagStore(kv, () => clock);

    await setFlag(store, "transfers", true, 30); // 30 минут
    expect(await isModuleOn(store, "transfers")).toBe(false); // выключен

    clock += 29 * 60;
    expect(await isModuleOn(store, "transfers")).toBe(false); // ещё действует

    clock += 2 * 60; // 31 минута
    expect(await isModuleOn(store, "transfers")).toBe(true); // снялся сам
    expect(await isReadonly(store)).toBe(false);
  });

  it("снятие вручную работает до истечения срока", async () => {
    let clock = T0;
    const kv = makeFakeKv(() => clock);
    const store = kvFlagStore(kv, () => clock);
    await setFlag(store, "promo", true, 30);
    expect(await isModuleOn(store, "promo")).toBe(false);
    await setFlag(store, "promo", false, 30);
    expect(await isModuleOn(store, "promo")).toBe(true);
  });

  it("wizard state сериализуется отдельно от формата флагов и читается обратно", async () => {
    let clock = T0;
    const kv = makeFakeKv(() => clock);
    const store = kvWizardStore(kv);
    const state = { kind: "task" as const, step: 1, data: { title: "Тест задания", description: "Описание" } };
    await store.put(673947355, state, 900);
    expect(await kv.get("wiz:673947355")).toBe(JSON.stringify(state));
    expect(await store.get(673947355)).toEqual(state);
    clock += 901;
    expect(await store.get(673947355)).toBeNull();
    await kv.put("wiz:673947356", "1|123456");
    expect(await store.get(673947356)).toBeNull();
  });
});
