import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { ensureSystemAccounts, register, balanceOf, systemAccountId } from "../src/domain/accounts";
import { accrue } from "../src/domain/money";
import { createMarketLot, marketGross, moderateMarketLot, applyToMarketLot, approveMarketApplication, deliverMarketOrder, confirmMarketOrder } from "../src/domain/market";
import { DEFAULT_SETTINGS } from "../src/settings";

const caps = { capMonth: 10000, capDay: 10000, capSeason: 100000 };
// Композиция комиссии: price лота — сумма исполнителя (net), заказчику
// списывается gross = ceil(net*100/(100-p)). При net=100, p=5: gross=106, fee=6.
const GROSS = marketGross(100, 5);
const FEE = GROSS - 100;

async function setup(buyerBalance: number) {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const buyer = await register(sql, DEFAULT_SETTINGS, seededRand(11), { tgId: 31, nick: "buyer", tgUsername: null }, T0);
  const seller = await register(sql, DEFAULT_SETTINGS, seededRand(12), { tgId: 32, nick: "seller", tgUsername: null }, T0);
  if (buyerBalance > 0) {
    await accrue(sql, caps, { toId: buyer.id, amount: buyerBalance, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed-buyer" }, T0);
  }
  return { sql, buyer, seller };
}

async function openLot(sql: ReturnType<typeof makeSql>, buyerId: number, price: number, proofRequired = false) {
  const lot = await createMarketLot(sql, { authorId: buyerId, title: "Задание", description: "Описание", price, proofRequired, ts: T0 });
  await moderateMarketLot(sql, { lotId: lot.id, moderatorId: buyerId, approve: true, reason: null, ts: T0 + 1 });
  return lot;
}

describe("гарды эскроу рынка", () => {
  it("одобрение заявки при нехватке средств заказчика: отказ, ничего не двигается", async () => {
    // GROSS-1 < gross: не хватает ровно на комиссию.
    const { sql, buyer, seller } = await setup(GROSS - 1);
    const lot = await openLot(sql, buyer.id, 100);
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: seller.id, ts: T0 + 2 });
    expect(app.ok).toBe(true);
    if (!app.ok) throw new Error(app.reason);
    const result = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: buyer.id, feePercent: 5, ts: T0 + 3 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("ожидался отказ");
    // Отказ объясняет валовую сумму с комиссией.
    if (!result.ok) expect(result.reason).toContain(String(GROSS));
    // Заявка остаётся на рассмотрении, лот открыт, заказа нет, деньги не двигались.
    expect((await sql.all("SELECT status FROM market_applications WHERE id = ?", app.applicationId))[0]).toEqual({ status: "pending" });
    expect((await sql.all("SELECT status FROM market_lots WHERE id = ?", lot.id))[0]).toEqual({ status: "open" });
    expect(await sql.all("SELECT id FROM market_orders")).toHaveLength(0);
    expect(await sql.all("SELECT id FROM ledger WHERE kind = 'purchase'")).toHaveLength(0);
    expect(await balanceOf(sql, buyer.id)).toBe(GROSS - 1);
  });

  it("повторное одобрение той же заявки не списывает деньги дважды", async () => {
    const { sql, buyer, seller } = await setup(GROSS);
    const lot = await openLot(sql, buyer.id, 100);
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: seller.id, ts: T0 + 2 });
    if (!app.ok) throw new Error(app.reason);
    const first = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: buyer.id, feePercent: 5, ts: T0 + 3 });
    expect(first.ok).toBe(true);
    const second = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: buyer.id, feePercent: 5, ts: T0 + 4 });
    expect(second.ok).toBe(false);
    expect(await sql.all("SELECT id FROM market_orders WHERE lot_id = ?", lot.id)).toHaveLength(1);
    expect(await sql.all("SELECT id FROM ledger WHERE kind = 'purchase'")).toHaveLength(1);
    expect(await balanceOf(sql, buyer.id)).toBe(0);
  });

  it("подтверждение при пустой казне откатывается целиком: заказ остаётся delivered, выплата не появляется", async () => {
    const { sql, buyer, seller } = await setup(GROSS);
    const lot = await openLot(sql, buyer.id, 100);
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: seller.id, ts: T0 + 2 });
    if (!app.ok) throw new Error(app.reason);
    const order = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: buyer.id, feePercent: 5, ts: T0 + 3 });
    if (!order.ok) throw new Error(order.reason);
    const delivered = await deliverMarketOrder(sql, { orderId: order.orderId, sellerId: seller.id, proofFileId: "file", ts: T0 + 4 });
    expect(delivered.ok).toBe(true);
    // Тестовый чит: казна пуста — выплата обязана откатить весь batch, а не оставить «выполненный» заказ без денег.
    const treasury = await systemAccountId(sql, "treasury");
    await sql.run("UPDATE balances SET balance = 0 WHERE account_id = ?", treasury);
    await expect(confirmMarketOrder(sql, { orderId: order.orderId, buyerId: buyer.id, ts: T0 + 5 })).rejects.toThrow(/insufficient funds/);
    expect((await sql.all("SELECT status FROM market_orders WHERE id = ?", order.orderId))[0]).toEqual({ status: "delivered" });
    expect(await sql.all("SELECT id FROM ledger WHERE kind = 'treasury_out'")).toHaveLength(0);
    expect(await balanceOf(sql, seller.id)).toBe(0);
  });

  it("полный цикл: резервирование валовой суммы, доставка, выплата net целиком", async () => {
    const { sql, buyer, seller } = await setup(GROSS);
    const lot = await openLot(sql, buyer.id, 100);
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: seller.id, ts: T0 + 2 });
    if (!app.ok) throw new Error(app.reason);
    const order = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: buyer.id, feePercent: 5, ts: T0 + 3 });
    if (!order.ok) throw new Error(order.reason);
    expect(await balanceOf(sql, buyer.id)).toBe(0);
    const treasury = await systemAccountId(sql, "treasury");
    expect(await balanceOf(sql, treasury)).toBe(GROSS);
    expect((await deliverMarketOrder(sql, { orderId: order.orderId, sellerId: seller.id, proofFileId: null, ts: T0 + 4 })).ok).toBe(true);
    const confirmed = await confirmMarketOrder(sql, { orderId: order.orderId, buyerId: buyer.id, ts: T0 + 5 });
    expect(confirmed).toEqual({ ok: true, amount: 100 });
    expect(await balanceOf(sql, seller.id)).toBe(100);
    expect(await balanceOf(sql, treasury)).toBe(FEE);
  });
});
