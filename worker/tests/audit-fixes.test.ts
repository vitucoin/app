import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { ensureSystemAccounts, register, balanceOf, deleteAccount, systemAccountId } from "../src/domain/accounts";
import { accrue } from "../src/domain/money";
import { createTask, submitTask, reviewSubmission, grantApprovedTaskReward } from "../src/domain/tasks";
import { createMarketLot, marketGross, moderateMarketLot, applyToMarketLot, approveMarketApplication, deliverMarketOrder, confirmMarketOrder, disputeMarketOrder, resolveMarketDispute } from "../src/domain/market";
import { createCode, deleteCode, activateCode } from "../src/domain/codes";
import { DEFAULT_SETTINGS } from "../src/settings";

const caps = { capMonth: 100000, capDay: 100000, capSeason: 100000 };
const ranges = { small: [20, 50] as [number, number], medium: [50, 150] as [number, number], large: [150, 500] as [number, number] };

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const owner = await register(sql, DEFAULT_SETTINGS, seededRand(1), { tgId: 101, nick: "owner", tgUsername: null }, T0);
  await sql.run("UPDATE accounts SET role = 'owner' WHERE id = ?", owner.id);
  const admin = await register(sql, DEFAULT_SETTINGS, seededRand(2), { tgId: 102, nick: "admin", tgUsername: null }, T0);
  await sql.run("UPDATE accounts SET role = 'admin' WHERE id = ?", admin.id);
  const u1 = await register(sql, DEFAULT_SETTINGS, seededRand(3), { tgId: 103, nick: "u1", tgUsername: null }, T0);
  const u2 = await register(sql, DEFAULT_SETTINGS, seededRand(4), { tgId: 104, nick: "u2", tgUsername: null }, T0);
  return { sql, owner, admin, u1, u2 };
}

/**
 * Регрессии аудита 18.10.2026 (группа 1 + связанные Medium).
 * «Гонка» эмулируется детерминированно: pre-check обеих операций выполняется
 * до записи (как в реальном интерливинге изолятов), затем батчи идут подряд —
 * второй обязан откатиться триггером/UNIQUE, а не закоммититься при changes=0.
 */
describe("аудит 18.10: гонки и guard-триггеры", () => {
  it("F-031: награда за задание выплачивается один раз даже при двух поверхностях (бот+API)", async () => {
    const { sql, owner, admin, u1 } = await setup();
    const task = await createTask(sql, ranges, { title: "плакат", description: null, price: 40, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: admin.id }, T0);
    const sub = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: "готово" }, T0 + 1);
    if (!sub.ok) throw new Error(sub.reason);
    await reviewSubmission(sql, caps, { submissionId: sub.submissionId, approve: true, rejectReason: null, reviewerId: admin.id, opId: "rv1" }, T0 + 2);

    const first = await grantApprovedTaskReward(sql, caps, { submissionId: sub.submissionId, ownerId: owner.id }, T0 + 3);
    expect(first).toEqual({ ok: true, accountId: u1.id, amount: 40 });
    const second = await grantApprovedTaskReward(sql, caps, { submissionId: sub.submissionId, ownerId: owner.id }, T0 + 3);
    expect(second.ok).toBe(false);

    expect(await balanceOf(sql, u1.id)).toBe(40);
    expect(await sql.all("SELECT id FROM ledger WHERE kind = 'accrual' AND ref LIKE 'task:%'")).toHaveLength(1);
  });

  it("F-032: отказ одобрения не оставляет сиротскую строку очереди — награда за неодобренный отклик невозможна", async () => {
    const { sql, owner, admin, u1, u2 } = await setup();
    const task = await createTask(sql, ranges, { title: "одно место", description: null, price: 30, category: "small", proof: "none", slots: 1, expiresAt: null, createdBy: admin.id }, T0);
    const s1 = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: null }, T0 + 1);
    const s2 = await submitTask(sql, { taskId: task.id, accountId: u2.id, proofFileId: null, comment: null }, T0 + 2);
    if (!s1.ok || !s2.ok) throw new Error("setup");

    expect(await reviewSubmission(sql, caps, { submissionId: s1.submissionId, approve: true, rejectReason: null, reviewerId: admin.id, opId: "rv1" }, T0 + 3)).toEqual({ ok: true });
    // Второе одобрение: мест нет. Раньше batch коммитил строку очереди при guard=0.
    const second = await reviewSubmission(sql, caps, { submissionId: s2.submissionId, approve: true, rejectReason: null, reviewerId: admin.id, opId: "rv2" }, T0 + 4);
    expect(second.ok).toBe(false);

    const queue = await sql.all<{ submission_id: number }>("SELECT submission_id FROM task_reward_queue");
    expect(queue.map((q) => q.submission_id)).toEqual([s1.submissionId]);
    // Даже при ручном INSERT сиротской строки grant не пройдёт: JOIN-проверка
    // статуса отклика + триггер 0007.
    const g = await grantApprovedTaskReward(sql, caps, { submissionId: s2.submissionId, ownerId: owner.id }, T0 + 5);
    expect(g.ok).toBe(false);
    expect(await balanceOf(sql, u2.id)).toBe(0);
  });

  it("F-032b: прямой INSERT очереди на неодобренный отклик прерывается триггером", async () => {
    const { sql, admin, u1 } = await setup();
    const task = await createTask(sql, ranges, { title: "t", description: null, price: 30, category: "small", proof: "none", slots: null, expiresAt: null, createdBy: admin.id }, T0);
    const sub = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: null }, T0 + 1);
    if (!sub.ok) throw new Error("setup");
    await expect(
      sql.run("INSERT INTO task_reward_queue (submission_id, status, created_at) VALUES (?, 'pending', ?)", sub.submissionId, T0 + 2),
    ).rejects.toThrow(/approved submission/);
  });

  it("F-033: confirm и resolve(seller) по одному заказу — выплата ровно одна", async () => {
    const { sql, u1, u2 } = await setup();
    await accrue(sql, caps, { toId: u1.id, amount: marketGross(100, 5), kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed-buyer" }, T0);
    const lot = await createMarketLot(sql, { authorId: u1.id, title: "Задание", description: "Описание", price: 100, proofRequired: false, ts: T0 + 1 });
    await moderateMarketLot(sql, { lotId: lot.id, moderatorId: u1.id, approve: true, reason: null, ts: T0 + 2 });
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: u2.id, ts: T0 + 3 });
    if (!app.ok) throw new Error(app.reason);
    const order = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: u1.id, feePercent: 5, ts: T0 + 4 });
    if (!order.ok) throw new Error(order.reason);
    await deliverMarketOrder(sql, { orderId: order.orderId, sellerId: u2.id, proofFileId: null, ts: T0 + 5 });

    // Интерливинг: оба pre-check прошли (заказ delivered), затем dispute→confirm→resolve.
    // Реальная гонка аудита: confirm и resolve(seller) параллельно по delivered/disputed.
    const confirmed = await confirmMarketOrder(sql, { orderId: order.orderId, buyerId: u1.id, ts: T0 + 6 });
    expect(confirmed.ok).toBe(true);
    // Спор по закрытому заказу невозможен; эмулируем второй путь выплаты напрямую:
    // resolve после confirm должен откатиться триггером/op_id.
    await sql.run("UPDATE market_orders SET status = 'disputed' WHERE id = ?", order.orderId); // только тест: статусный переход назад
    const resolved = await resolveMarketDispute(sql, { orderId: order.orderId, moderatorId: u1.id, winner: "seller", ts: T0 + 7 });
    expect(resolved.ok).toBe(false);
    expect(await balanceOf(sql, u2.id)).toBe(100); // одна выплата (net целиком), не две
    expect(await sql.all("SELECT id FROM ledger WHERE op_id = ?", `market:payout:${order.orderId}`)).toHaveLength(1);
  });

  it("F-034: два одобрения разных заявок одного лота — эскроу списывается один раз", async () => {
    const { sql, u1, u2 } = await setup();
    const u3 = await register(sql, DEFAULT_SETTINGS, seededRand(5), { tgId: 105, nick: "u3", tgUsername: null }, T0);
    await accrue(sql, caps, { toId: u1.id, amount: 1000, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed" }, T0);
    const lot = await createMarketLot(sql, { authorId: u1.id, title: "Задание", description: "Описание", price: 100, proofRequired: false, ts: T0 + 1 });
    await moderateMarketLot(sql, { lotId: lot.id, moderatorId: u1.id, approve: true, reason: null, ts: T0 + 2 });
    const a2 = await applyToMarketLot(sql, { lotId: lot.id, applicantId: u2.id, ts: T0 + 3 });
    const a3 = await applyToMarketLot(sql, { lotId: lot.id, applicantId: u3.id, ts: T0 + 4 });
    if (!a2.ok || !a3.ok) throw new Error("setup");

    const first = await approveMarketApplication(sql, { applicationId: a2.applicationId, authorId: u1.id, feePercent: 5, ts: T0 + 5 });
    expect(first.ok).toBe(true);
    // Гонка: pre-check второй заявки прошёл бы (лот был open), но batch обязан
    // откатиться — лот закрыт и уникальный индекс «один активный заказ» не пускает.
    const second = await approveMarketApplication(sql, { applicationId: a3.applicationId, authorId: u1.id, feePercent: 5, ts: T0 + 5 });
    expect(second.ok).toBe(false);

    expect(await sql.all("SELECT id FROM market_orders WHERE lot_id = ?", lot.id)).toHaveLength(1);
    expect(await balanceOf(sql, u1.id)).toBe(1000 - marketGross(100, 5)); // одно списание (gross), не два
    expect(await sql.all("SELECT id FROM ledger WHERE kind = 'purchase'")).toHaveLength(1);
  });

  it("F-035: два /delme — burn ровно один", async () => {
    const { sql, u1 } = await setup();
    const burn = await systemAccountId(sql, "burn");
    await accrue(sql, caps, { toId: u1.id, amount: 77, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed" }, T0);
    // Гонка: оба прочитали баланс 77 до записи.
    const [r1, r2] = await Promise.all([
      deleteAccount(sql, u1.id, burn, { burnOnDelete: 1 }, T0 + 1),
      deleteAccount(sql, u1.id, burn, { burnOnDelete: 1 }, T0 + 2),
    ]);
    expect([r1, r2].filter((r) => r > 0).length).toBeLessThanOrEqual(1);
    expect(await balanceOf(sql, burn)).toBe(77);
    expect(await sql.all("SELECT id FROM ledger WHERE kind = 'burn'")).toHaveLength(1);
  });

  it("F-002: INSERT OR REPLACE по ledger прерывается (append-only на уровне движка)", async () => {
    const { sql, u1 } = await setup();
    await accrue(sql, caps, { toId: u1.id, amount: 1000, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed-op" }, T0);
    await expect(
      sql.run(
        "INSERT OR REPLACE INTO ledger (ts, kind, from_id, to_id, amount, reason, ref, actor_id, op_id) VALUES (?, 'accrual', NULL, ?, 1, 'подмена', NULL, NULL, 'seed-op')",
        T0 + 1, u1.id,
      ),
    ).rejects.toThrow(/append-only/);
    expect((await sql.all<{ amount: number }>("SELECT amount FROM ledger WHERE op_id = 'seed-op'"))[0]!.amount).toBe(1000);
  });

  it("F-002: INSERT OR REPLACE по task_reward_queue не сбрасывает granted", async () => {
    const { sql, owner, admin, u1 } = await setup();
    const task = await createTask(sql, ranges, { title: "t", description: null, price: 30, category: "small", proof: "none", slots: null, expiresAt: null, createdBy: admin.id }, T0);
    const sub = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: null }, T0 + 1);
    if (!sub.ok) throw new Error("setup");
    await reviewSubmission(sql, caps, { submissionId: sub.submissionId, approve: true, rejectReason: null, reviewerId: admin.id, opId: "rv1" }, T0 + 2);
    await grantApprovedTaskReward(sql, caps, { submissionId: sub.submissionId, ownerId: owner.id }, T0 + 3);
    await expect(
      sql.run("INSERT OR REPLACE INTO task_reward_queue (submission_id, status, created_at) VALUES (?, 'pending', ?)", sub.submissionId, T0 + 4),
    ).rejects.toThrow(/already queued|forward-only/);
  });

  it("F-041: нецелая сумма в ledger прерывается триггером", async () => {
    const { sql, u1 } = await setup();
    await expect(
      sql.run(
        "INSERT INTO ledger (ts, kind, from_id, to_id, amount, reason, ref, actor_id, op_id) VALUES (?, 'accrual', NULL, ?, 1.5, 'x', NULL, NULL, ?)",
        T0, u1.id, "frac-op",
      ),
    ).rejects.toThrow(/integer/);
  });

  it("F-021: admin не удаляет чужой код, owner — может", async () => {
    const { sql, owner, admin } = await setup();
    const row = await createCode(sql, seededRand(9), { kind: "promo", value: 10, maxActivations: 5, hours: 24, label: null, createdBy: owner.id }, T0);
    const denied = await deleteCode(sql, { codeId: row.id, actorId: admin.id }, T0 + 1);
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.reason).toContain("создатель или владелец");
    expect((await sql.all("SELECT active FROM codes WHERE id = ?", row.id))[0]).toEqual({ active: 1 });
    const allowed = await deleteCode(sql, { codeId: row.id, actorId: owner.id }, T0 + 2);
    expect(allowed).toEqual({ ok: true, burned: 50 });
  });

  it("F-037: композиция комиссии — net=1 допустим, нулевой выплаты больше не существует", async () => {
    const { sql, u1, u2 } = await setup();
    // Старая модель: price=1, комиссия ceil(5%)=1 → выплата 0 → заказ висел вечно.
    // Новая: price — сумма исполнителя, заказчику списывается gross=2, выплата 1.
    await expect(
      createMarketLot(sql, { authorId: u1.id, title: "t", description: "d", price: 0, proofRequired: false, ts: T0 }),
    ).rejects.toThrow(/не меньше 1/);
    await expect(
      createMarketLot(sql, { authorId: u1.id, title: "t", description: "d", price: 1.5, proofRequired: false, ts: T0 }),
    ).rejects.toThrow(/целым/);
    // net=1 создаётся и полный цикл проходит с положительной выплатой.
    await accrue(sql, caps, { toId: u1.id, amount: marketGross(1, 5), kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed" }, T0);
    const lot = await createMarketLot(sql, { authorId: u1.id, title: "Мелочь", description: "d", price: 1, proofRequired: false, ts: T0 });
    await moderateMarketLot(sql, { lotId: lot.id, moderatorId: u1.id, approve: true, reason: null, ts: T0 + 1 });
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: u2.id, ts: T0 + 2 });
    if (!app.ok) throw new Error(app.reason);
    const order = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: u1.id, feePercent: 5, ts: T0 + 3 });
    if (!order.ok) throw new Error(order.reason);
    await deliverMarketOrder(sql, { orderId: order.orderId, sellerId: u2.id, proofFileId: null, ts: T0 + 4 });
    expect(await confirmMarketOrder(sql, { orderId: order.orderId, buyerId: u1.id, ts: T0 + 5 })).toEqual({ ok: true, amount: 1 });
    expect(await balanceOf(sql, u2.id)).toBe(1);
  });

  it("F-038: исключение финального batch активации возвращает резерв слота", async () => {
    const { sql, u1, u2 } = await setup();
    const row = await createCode(sql, seededRand(11), { kind: "promo", value: 50, maxActivations: 1, hours: 24, label: null, createdBy: u1.id }, T0);
    // Первый раз — штатно.
    const ok = await activateCode(sql, { ...caps, qrOldPercent: 65, qrUsesPerAccount: 5, qrNewUserHours: 24 }, { code: row.code, accountId: u2.id, accountCreatedAt: T0 - 10, opId: "act-1" }, T0 + 1);
    expect(ok.ok).toBe(true);
    // Второй аккаунт, НО с тем же op_id — батч упадёт на UNIQUE: резерв обязан вернуться.
    const u3 = await register(sql, DEFAULT_SETTINGS, seededRand(6), { tgId: 106, nick: "u3", tgUsername: null }, T0);
    await sql.run("UPDATE codes SET used_count = 0, max_activations = 2 WHERE id = ?", row.id);
    const dup = await activateCode(sql, { ...caps, qrOldPercent: 65, qrUsesPerAccount: 5, qrNewUserHours: 24 }, { code: row.code, accountId: u3.id, accountCreatedAt: T0 - 10, opId: "act-1" }, T0 + 2);
    expect(dup.ok).toBe(false);
    // Резерв второй попытки (0→1) откатился обратно в 0 — без фикса F-038
    // used_count остался бы 1 при нуле активаций u3 (утечка слота).
    const after = await sql.all<{ used_count: number }>("SELECT used_count FROM codes WHERE id = ?", row.id);
    expect(after[0]!.used_count).toBe(0);
    expect(await balanceOf(sql, u3.id)).toBe(0);
  });

  it("S5-F05: hours=NaN в createCode отклоняется доменом", async () => {
    const { sql, owner } = await setup();
    await expect(
      createCode(sql, seededRand(12), { kind: "promo", value: 10, maxActivations: 1, hours: NaN, label: null, createdBy: owner.id }, T0),
    ).rejects.toThrow(/Срок действия/);
  });

  it("S5-F06: category/proof вне whitelist отклоняются до CHECK-ошибки БД", async () => {
    const { sql, admin } = await setup();
    await expect(
      createTask(sql, ranges, { title: "t", description: null, price: 30, category: "huge" as never, proof: "optional", slots: null, expiresAt: null, createdBy: admin.id }, T0),
    ).rejects.toThrow(/категория/);
    await expect(
      createTask(sql, ranges, { title: "t", description: null, price: 30, category: "small", proof: "maybe" as never, slots: null, expiresAt: null, createdBy: admin.id }, T0),
    ).rejects.toThrow(/подтверждения/);
  });

  it("F-034b: approve после reject той же заявки не двигает деньги", async () => {
    const { sql, u1, u2 } = await setup();
    await accrue(sql, caps, { toId: u1.id, amount: 500, kind: "accrual", reason: "seed", ref: null, actorId: null, opId: "seed" }, T0);
    const lot = await createMarketLot(sql, { authorId: u1.id, title: "Задание", description: "Описание", price: 100, proofRequired: false, ts: T0 + 1 });
    await moderateMarketLot(sql, { lotId: lot.id, moderatorId: u1.id, approve: true, reason: null, ts: T0 + 2 });
    const app = await applyToMarketLot(sql, { lotId: lot.id, applicantId: u2.id, ts: T0 + 3 });
    if (!app.ok) throw new Error(app.reason);
    await sql.run("UPDATE market_applications SET status = 'rejected', reject_reason = 'нет', reviewed_at = ? WHERE id = ?", T0 + 4, app.applicationId);
    // Гонка: pre-check видел pending, заявка уже rejected — batch откатывается.
    const r = await approveMarketApplication(sql, { applicationId: app.applicationId, authorId: u1.id, feePercent: 5, ts: T0 + 5 });
    expect(r.ok).toBe(false);
    expect(await balanceOf(sql, u1.id)).toBe(500);
    expect(await sql.all("SELECT id FROM market_orders")).toHaveLength(0);
  });
});
