import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { ensureSystemAccounts, register, balanceOf, systemAccountId } from "../src/domain/accounts";
import { accrue } from "../src/domain/money";
import { createMarketLot, listMarketLots, marketGross, moderateMarketLot, applyToMarketLot, approveMarketApplication, deliverMarketOrder, confirmMarketOrder } from "../src/domain/market";
import { DEFAULT_SETTINGS } from "../src/settings";

const caps = { capMonth: 10000, capDay: 10000, capSeason: 100000 };
// Композиция комиссии: price лота — сумма исполнителя (net), заказчику
// списывается gross = ceil(net*100/(100-p)). При net=100, p=5: gross=106, fee=6.
const GROSS = marketGross(100, 5);
const FEE = GROSS - 100;

async function setup(authorBalance = 0, applicantBalance = 0) {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const author = await register(sql, DEFAULT_SETTINGS, seededRand(21), { tgId: 41, nick: "author", tgUsername: null }, T0);
  const applicant = await register(sql, DEFAULT_SETTINGS, seededRand(22), { tgId: 42, nick: "applicant", tgUsername: null }, T0);
  if (authorBalance > 0) {
    await accrue(sql, caps, { toId: author.id, amount: authorBalance, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed-author" }, T0);
  }
  if (applicantBalance > 0) {
    await accrue(sql, caps, { toId: applicant.id, amount: applicantBalance, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed-applicant" }, T0);
  }
  return { sql, author, applicant };
}

async function openLot(sql: ReturnType<typeof makeSql>, authorId: number, kind: "offer" | "want", price: number, proofRequired = false) {
  const lot = await createMarketLot(sql, { authorId, title: "Объявление", description: "Описание", price, proofRequired, kind, ts: T0 });
  await moderateMarketLot(sql, { lotId: lot.id, moderatorId: authorId, approve: true, reason: null, ts: T0 + 1 });
  return lot;
}

describe("зеркальный эскроу offer-лотов", () => {
  it("создаёт offer-лот с kind='offer' и фильтрует список по kind", async () => {
    const { sql, author } = await setup();
    const offer = await createMarketLot(sql, { authorId: author.id, title: "Сделаю сайт", description: "Лендинг", price: 300, proofRequired: true, kind: "offer", ts: T0 });
    expect(offer.kind).toBe("offer");
    expect((await sql.all("SELECT kind FROM market_lots WHERE id = ?", offer.id))[0]).toEqual({ kind: "offer" });
    // До модерации лот скрыт
    expect(await listMarketLots(sql)).toHaveLength(0);
    await moderateMarketLot(sql, { lotId: offer.id, moderatorId: author.id, approve: true, reason: null, ts: T0 + 1 });
    const want = await openLot(sql, author.id, "want", 100);
    expect((await listMarketLots(sql)).map((l) => l.id).sort()).toEqual([offer.id, want.id].sort());
    expect((await listMarketLots(sql, "offer")).map((l) => l.id)).toEqual([offer.id]);
    expect((await listMarketLots(sql, "want")).map((l) => l.id)).toEqual([want.id]);
  });

  it("дефолт kind — want (обратная совместимость)", async () => {
    const { sql, author } = await setup();
    const lot = await createMarketLot(sql, { authorId: author.id, title: "Задание", description: "Описание", price: 100, proofRequired: false, ts: T0 });
    expect(lot.kind).toBe("want");
  });

  it("одобрение offer-лота замораживает валовую сумму ОТКЛИКНУВШЕГОСЯ: buyer=applicant, seller=author", async () => {
    const { sql, author, applicant } = await setup(0, GROSS);
    const lot = await openLot(sql, author.id, "offer", 100);
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: applicant.id, ts: T0 + 2 });
    expect(app.ok).toBe(true);
    if (!app.ok) throw new Error(app.reason);
    const order = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: author.id, feePercent: 5, ts: T0 + 3 });
    expect(order.ok).toBe(true);
    if (!order.ok) throw new Error(order.reason);
    // Эскроу списан у откликнувшегося (gross), автор не платил
    expect(await balanceOf(sql, applicant.id)).toBe(0);
    expect(await balanceOf(sql, author.id)).toBe(0);
    const treasury = await systemAccountId(sql, "treasury");
    expect(await balanceOf(sql, treasury)).toBe(GROSS);
    // Журнал: from_id = applicant, amount = gross
    const hold = (await sql.all<{ from_id: number; to_id: number; amount: number; actor_id: number; op_id: string }>("SELECT from_id,to_id,amount,actor_id,op_id FROM ledger WHERE kind = 'purchase'"))[0]!;
    expect(hold).toEqual({ from_id: applicant.id, to_id: treasury, amount: GROSS, actor_id: applicant.id, op_id: `market:hold:${app.applicationId}` });
    // Роли в заказе зеркальны: buyer=applicant, seller=author; amount=gross, fee=комиссия
    const row = (await sql.all<{ buyer_id: number; seller_id: number; amount: number; fee: number; status: string }>("SELECT buyer_id,seller_id,amount,fee,status FROM market_orders WHERE id = ?", order.orderId))[0]!;
    expect(row).toEqual({ buyer_id: applicant.id, seller_id: author.id, amount: GROSS, fee: FEE, status: "held" });
    expect((await sql.all("SELECT status FROM market_lots WHERE id = ?", lot.id))[0]).toEqual({ status: "closed" });
  });

  it("полный цикл offer-лота: доставка автором, приёмка откликнувшимся, выплата net целиком", async () => {
    const { sql, author, applicant } = await setup(0, GROSS);
    const lot = await openLot(sql, author.id, "offer", 100);
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: applicant.id, ts: T0 + 2 });
    if (!app.ok) throw new Error(app.reason);
    const order = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: author.id, feePercent: 5, ts: T0 + 3 });
    if (!order.ok) throw new Error(order.reason);
    // Доставка — seller (автор); работа от откликнувшегося отклоняется
    expect(await deliverMarketOrder(sql, { orderId: order.orderId, sellerId: applicant.id, proofFileId: "file", ts: T0 + 4 })).toEqual({ ok: false, reason: "Отправить работу может только исполнитель" });
    expect((await deliverMarketOrder(sql, { orderId: order.orderId, sellerId: author.id, proofFileId: "file", ts: T0 + 4 })).ok).toBe(true);
    // Приёмка — buyer (откликнувшийся); выплата автору = net = 100 (amount - fee)
    const confirmed = await confirmMarketOrder(sql, { orderId: order.orderId, buyerId: applicant.id, ts: T0 + 5 });
    expect(confirmed).toEqual({ ok: true, amount: 100 });
    expect(await balanceOf(sql, author.id)).toBe(100);
    const treasury = await systemAccountId(sql, "treasury");
    expect(await balanceOf(sql, treasury)).toBe(FEE);
    expect(await balanceOf(sql, applicant.id)).toBe(0);
  });

  it("нехватка витов у откликнувшегося при одобрении offer-лота: отказ, деньги не двигались", async () => {
    // 105 < gross(100, 5%) = 106: суммы исполнителя не хватает на валовую с комиссией.
    const { sql, author, applicant } = await setup(0, GROSS - 1);
    const lot = await openLot(sql, author.id, "offer", 100);
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: applicant.id, ts: T0 + 2 });
    if (!app.ok) throw new Error(app.reason);
    const result = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: author.id, feePercent: 5, ts: T0 + 3 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("ожидался отказ");
    // Заявка на рассмотрении, лот открыт, заказа нет, баланс откликнувшегося не тронут
    expect((await sql.all("SELECT status FROM market_applications WHERE id = ?", app.applicationId))[0]).toEqual({ status: "pending" });
    expect((await sql.all("SELECT status FROM market_lots WHERE id = ?", lot.id))[0]).toEqual({ status: "open" });
    expect(await sql.all("SELECT id FROM market_orders")).toHaveLength(0);
    expect(await sql.all("SELECT id FROM ledger WHERE kind = 'purchase'")).toHaveLength(0);
    expect(await balanceOf(sql, applicant.id)).toBe(GROSS - 1);
    expect(await balanceOf(sql, author.id)).toBe(0);
  });

  it("повторное одобрение той же заявки offer-лота отклонено, деньги списаны один раз", async () => {
    const { sql, author, applicant } = await setup(0, GROSS);
    const lot = await openLot(sql, author.id, "offer", 100);
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: applicant.id, ts: T0 + 2 });
    if (!app.ok) throw new Error(app.reason);
    const first = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: author.id, feePercent: 5, ts: T0 + 3 });
    expect(first.ok).toBe(true);
    const second = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: author.id, feePercent: 5, ts: T0 + 4 });
    expect(second.ok).toBe(false);
    expect(await sql.all("SELECT id FROM market_orders WHERE lot_id = ?", lot.id)).toHaveLength(1);
    expect(await sql.all("SELECT id FROM ledger WHERE kind = 'purchase'")).toHaveLength(1);
    expect(await balanceOf(sql, applicant.id)).toBe(0);
  });

  it("одобрить заявку может только автор объявления", async () => {
    const { sql, author, applicant } = await setup(0, GROSS);
    const lot = await openLot(sql, author.id, "offer", 100);
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: applicant.id, ts: T0 + 2 });
    if (!app.ok) throw new Error(app.reason);
    const result = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: applicant.id, feePercent: 5, ts: T0 + 3 });
    expect(result.ok).toBe(false);
    expect(await balanceOf(sql, applicant.id)).toBe(GROSS);
    expect(await sql.all("SELECT id FROM market_orders")).toHaveLength(0);
  });

  it("guard-триггер 0008: held-заказ offer-лота без одобренной заявки прерывается", async () => {
    const { sql, author, applicant } = await setup(0, GROSS);
    const lot = await openLot(sql, author.id, "offer", 100);
    // Заявка pending, прямой INSERT held-заказа (buyer=applicant для offer) — ABORT
    await applyToMarketLot(sql, { lotId: lot.id, applicantId: applicant.id, ts: T0 + 2 });
    await expect(sql.run("INSERT INTO market_orders(lot_id,buyer_id,seller_id,amount,fee,status,created_at,updated_at) VALUES(?,?,?,100,5,'held',?,?)", lot.id, applicant.id, author.id, T0 + 3, T0 + 3)).rejects.toThrow(/market hold requires approved application/);
    expect(await sql.all("SELECT id FROM market_orders")).toHaveLength(0);
  });

  it("guard-триггер 0008 различает kind: для offer-лота заявка сверяется с buyer, не seller", async () => {
    const { sql, author, applicant } = await setup(0, GROSS);
    const lot = await openLot(sql, author.id, "offer", 100);
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: applicant.id, ts: T0 + 2 });
    if (!app.ok) throw new Error(app.reason);
    // Одобрена вручную, лот остаётся открытым (как в market-moderation setup2)
    await sql.run("UPDATE market_applications SET status = 'approved' WHERE id = ?", app.applicationId);
    // Неверная пара ролей для offer (buyer=author, seller=applicant) — ABORT:
    // одобренная заявка есть, но её applicant не совпадает с buyer заказа.
    await expect(sql.run("INSERT INTO market_orders(lot_id,buyer_id,seller_id,amount,fee,status,created_at,updated_at) VALUES(?,?,?,100,5,'held',?,?)", lot.id, author.id, applicant.id, T0 + 3, T0 + 3)).rejects.toThrow(/market hold requires approved application/);
    // Верная пара для offer (buyer=applicant, seller=author) — проходит
    const r = await sql.run("INSERT INTO market_orders(lot_id,buyer_id,seller_id,amount,fee,status,created_at,updated_at) VALUES(?,?,?,100,5,'held',?,?)", lot.id, applicant.id, author.id, T0 + 3, T0 + 3);
    expect(r.changes).toBe(1);
  });

  it("регресс want-лота: эскроу по-прежнему на авторе, цикл без изменений", async () => {
    const { sql, author, applicant } = await setup(GROSS, 0);
    const lot = await openLot(sql, author.id, "want", 100);
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: applicant.id, ts: T0 + 2 });
    if (!app.ok) throw new Error(app.reason);
    const order = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: author.id, feePercent: 5, ts: T0 + 3 });
    expect(order.ok).toBe(true);
    if (!order.ok) throw new Error(order.reason);
    expect(await balanceOf(sql, author.id)).toBe(0);
    expect((await sql.all<{ from_id: number }>("SELECT from_id FROM ledger WHERE kind = 'purchase'"))[0]).toEqual({ from_id: author.id });
    const row = (await sql.all<{ buyer_id: number; seller_id: number }>("SELECT buyer_id,seller_id FROM market_orders WHERE id = ?", order.orderId))[0]!;
    expect(row).toEqual({ buyer_id: author.id, seller_id: applicant.id });
    expect((await deliverMarketOrder(sql, { orderId: order.orderId, sellerId: applicant.id, proofFileId: null, ts: T0 + 4 })).ok).toBe(true);
    const confirmed = await confirmMarketOrder(sql, { orderId: order.orderId, buyerId: author.id, ts: T0 + 5 });
    expect(confirmed).toEqual({ ok: true, amount: 100 });
    expect(await balanceOf(sql, applicant.id)).toBe(100);
  });
});

describe("композиция комиссии рынка (net + комиссия сверху)", () => {
  it("marketGross: округление вверх, граница net=1 и нулевая комиссия", () => {
    expect(marketGross(100, 5)).toBe(106); // fee=6, ровно 5.66 -> ceil
    expect(marketGross(1, 5)).toBe(2);     // F-037 больше невозможен: выплата 1 > 0
    expect(marketGross(50, 0)).toBe(50);   // нулевая комиссия: gross = net
    expect(marketGross(20, 10)).toBe(23);  // 22.2 -> 23
  });

  it("net=1: полный цикл проходит, выплата 1 вит, комиссия 1 в казне", async () => {
    const { sql, author, applicant } = await setup(2, 0);
    const lot = await openLot(sql, author.id, "want", 1);
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: applicant.id, ts: T0 + 2 });
    if (!app.ok) throw new Error(app.reason);
    const order = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: author.id, feePercent: 5, ts: T0 + 3 });
    expect(order.ok).toBe(true);
    if (!order.ok) throw new Error(order.reason);
    expect(await balanceOf(sql, author.id)).toBe(0); // списано gross=2
    const treasury = await systemAccountId(sql, "treasury");
    expect(await balanceOf(sql, treasury)).toBe(2);
    expect((await deliverMarketOrder(sql, { orderId: order.orderId, sellerId: applicant.id, proofFileId: null, ts: T0 + 4 })).ok).toBe(true);
    const confirmed = await confirmMarketOrder(sql, { orderId: order.orderId, buyerId: author.id, ts: T0 + 5 });
    expect(confirmed).toEqual({ ok: true, amount: 1 }); // исполнитель получил свой 1 вит
    expect(await balanceOf(sql, applicant.id)).toBe(1);
    expect(await balanceOf(sql, treasury)).toBe(1);     // комиссия осталась в казне
  });

  it("createMarketLot принимает net=1 (минимум старой модели снят)", async () => {
    const { sql, author } = await setup();
    const lot = await createMarketLot(sql, { authorId: author.id, title: "Мелочь", description: "Описание", price: 1, proofRequired: false, ts: T0 });
    expect(lot.price).toBe(1);
    await expect(
      createMarketLot(sql, { authorId: author.id, title: "Ноль", description: "Описание", price: 0, proofRequired: false, ts: T0 }),
    ).rejects.toThrow(/не меньше 1/);
  });
});
