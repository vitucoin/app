import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { ensureSystemAccounts, register, balanceOf } from "../src/domain/accounts";
import { createTask, submitTask, reviewSubmission, pendingSubmissions } from "../src/domain/tasks";
import { DEFAULT_SETTINGS } from "../src/settings";

const ranges = {
  small: DEFAULT_SETTINGS.taskPriceSmall,
  medium: DEFAULT_SETTINGS.taskPriceMedium,
  large: DEFAULT_SETTINGS.taskPriceLarge,
};
const caps = {
  capMonth: DEFAULT_SETTINGS.capMonth,
  capDay: DEFAULT_SETTINGS.capDay,
  capSeason: DEFAULT_SETTINGS.capSeason,
};

async function setup() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const rand = seededRand(7);
  const owner = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 9, nick: "O", tgUsername: "o" }, T0);
  const admin = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 8, nick: "M", tgUsername: "m" }, T0);
  const u1 = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1, nick: "U1", tgUsername: "u1" }, T0);
  const u2 = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 2, nick: "U2", tgUsername: "u2" }, T0);
  return { sql, rand, owner, admin, u1, u2 };
}

describe("задания", () => {
  it("цена вне диапазона категории отклоняется", async () => {
    const { sql, owner } = await setup();
    await expect(
      createTask(sql, ranges, { title: "x", description: null, price: 999, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: owner.id }, T0),
    ).rejects.toThrow(/диапазоне/);
  });

  it("одобрение начисляет ровно один раз, повторное отклоняется", async () => {
    const { sql, owner, admin, u1 } = await setup();
    const task = await createTask(sql, ranges, { title: "плакат", description: null, price: 40, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    const sub = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: "сделал" }, T0 + 10);
    expect(sub.ok).toBe(true);

    const r1 = await reviewSubmission(sql, caps, { submissionId: (sub as { submissionId: number }).submissionId, approve: true, rejectReason: null, reviewerId: admin.id, opId: "rv1" }, T0 + 20);
    expect(r1).toEqual({ ok: true });
    expect(await balanceOf(sql, u1.id)).toBe(40);

    const r2 = await reviewSubmission(sql, caps, { submissionId: (sub as { submissionId: number }).submissionId, approve: true, rejectReason: null, reviewerId: admin.id, opId: "rv2" }, T0 + 30);
    expect(r2).toEqual({ ok: false, reason: "заявка уже разобрана" });
    expect(await balanceOf(sql, u1.id)).toBe(40);
  });

  it("отклонение требует причину и не начисляет", async () => {
    const { sql, owner, admin, u1 } = await setup();
    const task = await createTask(sql, ranges, { title: "плакат", description: null, price: 40, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    const sub = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: null }, T0 + 10);
    await expect(
      reviewSubmission(sql, caps, { submissionId: (sub as { submissionId: number }).submissionId, approve: false, rejectReason: null, reviewerId: admin.id, opId: "rv1" }, T0 + 20),
    ).rejects.toThrow(/причина/);
    expect(await balanceOf(sql, u1.id)).toBe(0);
  });

  it("места не уходят в минус и закрывают задание", async () => {
    const { sql, owner, admin, u1, u2 } = await setup();
    const task = await createTask(sql, ranges, { title: "два места", description: null, price: 30, category: "small", proof: "none", slots: 2, expiresAt: null, createdBy: owner.id }, T0);

    const s1 = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: null }, T0 + 10);
    const s2 = await submitTask(sql, { taskId: task.id, accountId: u2.id, proofFileId: null, comment: null }, T0 + 11);
    await reviewSubmission(sql, caps, { submissionId: (s1 as { submissionId: number }).submissionId, approve: true, rejectReason: null, reviewerId: admin.id, opId: "rv1" }, T0 + 20);
    await reviewSubmission(sql, caps, { submissionId: (s2 as { submissionId: number }).submissionId, approve: true, rejectReason: null, reviewerId: admin.id, opId: "rv2" }, T0 + 21);

    const rows = await sql.all<{ taken_count: number; status: string }>("SELECT taken_count, status FROM tasks WHERE id = ?", task.id);
    expect(rows[0]!.taken_count).toBe(2);
    expect(rows[0]!.status).toBe("closed");

    const u3 = await register(sql, DEFAULT_SETTINGS, seededRand(3), { tgId: 3, nick: "U3", tgUsername: "u3" }, T0);
    const s3 = await submitTask(sql, { taskId: task.id, accountId: u3.id, proofFileId: null, comment: null }, T0 + 30);
    expect(s3).toEqual({ ok: false, reason: "задание закрыто" });
  });

  it("обязательное подтверждение: без фото заявка не принимается", async () => {
    const { sql, owner, u1 } = await setup();
    const task = await createTask(sql, ranges, { title: "фото обязательно", description: null, price: 60, category: "medium", proof: "required", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    const r = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: null }, T0 + 10);
    expect(r).toEqual({ ok: false, reason: "к этому заданию обязательно подтверждение" });
  });

  it("двойная подача заявки одним человеком отклоняется", async () => {
    const { sql, owner, u1 } = await setup();
    const task = await createTask(sql, ranges, { title: "x", description: null, price: 20, category: "small", proof: "none", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: null }, T0 + 10);
    const second = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: null }, T0 + 11);
    expect(second).toEqual({ ok: false, reason: "у вас уже есть заявка на это задание" });
    expect(await pendingSubmissions(sql)).toHaveLength(1);
  });
});
