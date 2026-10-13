import { describe, expect, it } from "vitest";
import { makeSql, seededRand, T0 } from "./harness";
import { ensureSystemAccounts, register, balanceOf, setRole } from "../src/domain/accounts";
import { createTask, submitTask, reviewSubmission, pendingSubmissions, grantApprovedTaskReward } from "../src/domain/tasks";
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
  await setRole(sql, owner.id, owner.id, "owner", 0, T0);
  const ownerRow = (await sql.all("SELECT * FROM accounts WHERE id = ?", owner.id))[0] as unknown as typeof owner;
  const admin = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 8, nick: "M", tgUsername: "m" }, T0);
  await setRole(sql, ownerRow.id, admin.id, "admin", 0, T0);
  const adminRow = (await sql.all("SELECT * FROM accounts WHERE id = ?", admin.id))[0] as unknown as typeof admin;
  const u1 = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 1, nick: "U1", tgUsername: "u1" }, T0);
  const u2 = await register(sql, DEFAULT_SETTINGS, rand, { tgId: 2, nick: "U2", tgUsername: "u2" }, T0);
  return { sql, rand, owner: ownerRow, admin: adminRow, u1, u2 };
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
    expect(await balanceOf(sql, u1.id)).toBe(0);
    expect(await sql.all("SELECT id FROM task_reward_queue WHERE submission_id = ? AND status = 'pending'", (sub as { submissionId: number }).submissionId)).toHaveLength(1);

    await expect(grantApprovedTaskReward(sql, caps, { submissionId: (sub as { submissionId: number }).submissionId, ownerId: admin.id, opId: "reward-admin" }, T0 + 25)).rejects.toThrow(/только владельцу/);
    expect(await grantApprovedTaskReward(sql, caps, { submissionId: (sub as { submissionId: number }).submissionId, ownerId: owner.id, opId: "reward-1" }, T0 + 30)).toEqual({ ok: true, accountId: u1.id, amount: 40 });
    expect(await balanceOf(sql, u1.id)).toBe(40);

    expect(await sql.all("SELECT id FROM ledger WHERE ref = ?", `task:${task.id}:submission:${(sub as { submissionId: number }).submissionId}`)).toHaveLength(1);
    await expect(grantApprovedTaskReward(sql, caps, { submissionId: (sub as { submissionId: number }).submissionId, ownerId: owner.id, opId: "reward-2" }, T0 + 40)).resolves.toEqual({ ok: false, reason: "Начисление уже проведено" });
    await expect(sql.run("DELETE FROM task_reward_queue WHERE submission_id = ?", (sub as { submissionId: number }).submissionId)).rejects.toThrow(/append-only/);
    await expect(sql.run("UPDATE task_reward_queue SET status = 'pending' WHERE submission_id = ?", (sub as { submissionId: number }).submissionId)).rejects.toThrow(/forward-only/);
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
    expect(s3).toEqual({ ok: false, reason: "Задание закрыто" });
  });

  it("обязательное подтверждение принимается текстом или фото, но пустое отклоняется", async () => {
    const { sql, owner, u1, u2, admin } = await setup();
    const task = await createTask(sql, ranges, { title: "фото обязательно", description: null, price: 60, category: "medium", proof: "required", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    expect(await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: null }, T0 + 10)).toEqual({ ok: false, reason: "К этому заданию обязательно подтверждение" });
    const textSubmission = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: "готово текстом" }, T0 + 11);
    expect(textSubmission.ok).toBe(true);
    const photoSubmission = await submitTask(sql, { taskId: task.id, accountId: u2.id, proofFileId: "telegram-file-id", comment: null }, T0 + 12);
    expect(photoSubmission.ok).toBe(true);
    if (!photoSubmission.ok) throw new Error("photo submission unexpectedly rejected");
    await expect(reviewSubmission(sql, caps, { submissionId: photoSubmission.submissionId, approve: true, rejectReason: null, reviewerId: admin.id, opId: "photo-review" }, T0 + 13)).resolves.toEqual({ ok: true });
  });

  it("двойная подача отклика одним человеком отклоняется", async () => {
    const { sql, owner, u1 } = await setup();
    const task = await createTask(sql, ranges, { title: "x", description: null, price: 20, category: "small", proof: "none", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: null }, T0 + 10);
    const second = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: null }, T0 + 11);
    expect(second).toEqual({ ok: false, reason: "У вас уже есть отклик на это задание" });
    expect(await pendingSubmissions(sql)).toHaveLength(1);
  });

  it("после отклонения можно откликнуться снова и получить одобрение", async () => {
    const { sql, owner, admin, u1 } = await setup();
    const task = await createTask(sql, ranges, { title: "плакат", description: null, price: 40, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    const first = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: "черновик" }, T0 + 10);
    expect(first.ok).toBe(true);
    const submissionId = (first as { submissionId: number }).submissionId;

    const reject = await reviewSubmission(sql, caps, { submissionId, approve: false, rejectReason: "переделай", reviewerId: admin.id, opId: "rv-rej" }, T0 + 20);
    expect(reject).toEqual({ ok: true });

    const second = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: "готово" }, T0 + 30);
    expect(second).toEqual({ ok: true, submissionId });

    const pending = await pendingSubmissions(sql);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.comment).toBe("готово");
    expect(pending[0]!.reject_reason).toBeNull();

    const approve = await reviewSubmission(sql, caps, { submissionId, approve: true, rejectReason: null, reviewerId: admin.id, opId: "rv-ok" }, T0 + 40);
    expect(approve).toEqual({ ok: true });
    expect(await sql.all("SELECT id FROM task_reward_queue WHERE submission_id = ? AND status = 'pending'", submissionId)).toHaveLength(1);
    expect(await grantApprovedTaskReward(sql, caps, { submissionId, ownerId: owner.id, opId: "reward-resub" }, T0 + 50)).toEqual({ ok: true, accountId: u1.id, amount: 40 });
    expect(await balanceOf(sql, u1.id)).toBe(40);
  });

  it("повторный разбор того же отклика отклоняется", async () => {
    const { sql, owner, admin, u1 } = await setup();
    const task = await createTask(sql, ranges, { title: "плакат", description: null, price: 40, category: "small", proof: "optional", slots: null, expiresAt: null, createdBy: owner.id }, T0);
    const sub = await submitTask(sql, { taskId: task.id, accountId: u1.id, proofFileId: null, comment: null }, T0 + 10);
    const submissionId = (sub as { submissionId: number }).submissionId;

    expect(await reviewSubmission(sql, caps, { submissionId, approve: true, rejectReason: null, reviewerId: admin.id, opId: "rv1" }, T0 + 20)).toEqual({ ok: true });
    expect(await reviewSubmission(sql, caps, { submissionId, approve: true, rejectReason: null, reviewerId: admin.id, opId: "rv2" }, T0 + 21)).toEqual({ ok: false, reason: "Отклик уже разобран" });
    expect(await sql.all("SELECT id FROM task_reward_queue WHERE submission_id = ?", submissionId)).toHaveLength(1);
    const rows = await sql.all<{ taken_count: number }>("SELECT taken_count FROM tasks WHERE id = ?", task.id);
    expect(rows[0]!.taken_count).toBe(1);
  });
});
