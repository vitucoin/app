import { describe, it, expect } from "vitest";
import { kvWizardStore } from "../src/flags";
import { makeFakeKv } from "./harness";

describe("kvWizardStore", () => {
  it("stores JSON state with an expiration separate from flag encoding", async () => {
    let now = 100;
    const kv = makeFakeKv(() => now);
    const store = kvWizardStore(kv);
    const state = {kind:"market_new" as const, step:1, data:{title:"Make a site"}};
    await store.put(123, state, 900);
    expect(await store.get(123)).toEqual(state);
    now = 1001;
    expect(await store.get(123)).toBeNull();
  });
});
