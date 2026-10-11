import type { CreditNotifier, Sql } from "../types";
import { DomainError } from "../types";
import { accrueChecks, accrueStmts } from "./money";
import type { AccrualOpts } from "./money";
import { audit } from "../audit";

export interface TaskRow {
  id: number;
  title: string;
  description: string | null;
  price: number;
  category: "small" | "medium" | "large";
  proof: "none" | "optional" | "required";
  slots: number | null;
  taken_count: number;
  status: "open" | "closed";
  expires_at: number | null;
  created_by: number;
  created_at: number;
}

export interface SubmissionRow {
  id: number;
  task_id: number;
  account_id: number;
  status: "pending" | "approved" | "rejected";
  proof_file_id: string | null;
  comment: string | null;
  reviewed_by: number | null;
  reviewed_at: number | null;
  reject_reason: string | null;
  created_at: number;
}

export interface PriceRanges {
  small: [number, number];
  medium: [number, number];
  large: [number, number];
}

export async function createTask(
  sql: Sql,
  ranges: PriceRanges,
  input: { title: string; description: string | null; price: number; category: TaskRow["category"]; proof: TaskRow["proof"]; slots: number | null; expiresAt: number | null; createdBy: number },
  ts: number,
): Promise<TaskRow> {
  const [lo, hi] = ranges[input.category];
  if (!Number.isInteger(input.price) || input.price < lo || input.price > hi) {
    throw new DomainError(`цена задания категории «${input.category}» должна быть в диапазоне ${lo}–${hi} витов`);
  }
  if (input.slots !== null && (!Number.isInteger(input.slots) || input.slots <= 0)) throw new DomainError("число мест — целое положительное или пусто");
  const r = await sql.run(
    `INSERT INTO tasks (title, description, price, category, proof, slots, taken_count, status, expires_at, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 'open', ?, ?, ?)`,
    input.title,
    input.description,
    input.price,
    input.category,
    input.proof,
    input.slots,
    input.expiresAt,
    input.createdBy,
    ts,
  );
  if (r.changes !== 1) throw new DomainError("не удалось создать задание");
  const rows = await sql.all<TaskRow>("SELECT * FROM tasks ORDER BY id DESC LIMIT 1");
  await audit(sql, ts, input.createdBy, "task_create", rows[0]!.id, `${input.title} price=${input.price} cat=${input.category}`);
  return rows[0]!;
}

export async function listOpenTasks(sql: Sql, ts: number): Promise<TaskRow[]> {
  return sql.all<TaskRow>(
    "SELECT * FROM tasks WHERE status = 'open' AND (expires_at IS NULL OR expires_at > ?) ORDER BY id DESC LIMIT 100",
    ts,
  );
}

export async function submitTask(
  sql: Sql,
  input: { taskId: number; accountId: number; proofFileId: string | null; comment: string | null },
  ts: number,
): Promise<{ ok: true; submissionId: number } | { ok: false; reason: string }> {
  const tasks = await sql.all<TaskRow>("SELECT * FROM tasks WHERE id = ? LIMIT 1", input.taskId);
  const task = tasks[0];
  if (!task) return { ok: false, reason: "задание не найдено" };
  if (task.status !== "open") return { ok: false, reason: "задание закрыто" };
  if (task.expires_at !== null && task.expires_at <= ts) return { ok: false, reason: "срок задания истёк" };
  if (task.slots !== null && task.taken_count >= task.slots) return { ok: false, reason: "места на задании закончились" };
  if (task.proof === "required" && !input.proofFileId) return { ok: false, reason: "к этому заданию обязательно подтверждение" };

  const existing = await sql.all<SubmissionRow>(
    "SELECT * FROM task_submissions WHERE task_id = ? AND account_id = ? LIMIT 1",
    input.taskId,
    input.accountId,
  );
  if (existing.length && existing[0]!.status === "pending") return { ok: false, reason: "у вас уже есть заявка на это задание" };
  if (existing.length && existing[0]!.status === "approved") return { ok: false, reason: "вы уже выполнили это задание" };

  const r = await sql.run(
    `INSERT INTO task_submissions (task_id, account_id, status, proof_file_id, comment, created_at)
     VALUES (?, ?, 'pending', ?, ?, ?)`,
    input.taskId,
    input.accountId,
    input.proofFileId,
    input.comment,
    ts,
  );
  if (r.changes !== 1) return { ok: false, reason: "не удалось подать заявку" };
  const rows = await sql.all<SubmissionRow>("SELECT id FROM task_submissions ORDER BY id DESC LIMIT 1");
  return { ok: true, submissionId: rows[0]!.id };
}

/**
 * Приёмка задания: одна транзакция — статус заявки, счётчик мест, начисление, аудит.
 * Повторное одобрение отклоняется; места не уходят в минус.
 */
export async function reviewSubmission(
  sql: Sql,
  opts: AccrualOpts,
  input: { submissionId: number; approve: boolean; rejectReason: string | null; reviewerId: number; opId: string },
  ts: number,
  notify?: CreditNotifier,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const subs = await sql.all<SubmissionRow>("SELECT * FROM task_submissions WHERE id = ? LIMIT 1", input.submissionId);
  const sub = subs[0];
  if (!sub) return { ok: false, reason: "заявка не найдена" };
  if (sub.status !== "pending") return { ok: false, reason: "заявка уже разобрана" };

  const tasks = await sql.all<TaskRow>("SELECT * FROM tasks WHERE id = ? LIMIT 1", sub.task_id);
  const task = tasks[0]!;

  if (!input.approve) {
    if (!input.rejectReason) throw new DomainError("при отклонении обязательна причина");
    await sql.run(
      "UPDATE task_submissions SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, reject_reason = ? WHERE id = ? AND status = 'pending'",
      input.reviewerId,
      ts,
      input.rejectReason,
      input.submissionId,
    );
    await audit(sql, ts, input.reviewerId, "review", input.submissionId, `rejected: ${input.rejectReason}`);
    return { ok: true };
  }

  const checks = await accrueChecks(sql, opts, sub.account_id, task.price, ts);
  if (!checks.ok) return checks;

  await sql.batch([
    {
      sql: "UPDATE task_submissions SET status = 'approved', reviewed_by = ?, reviewed_at = ? WHERE id = ? AND status = 'pending'",
      params: [input.reviewerId, ts, input.submissionId],
    },
    {
      sql: `UPDATE tasks SET taken_count = taken_count + 1,
                   status = CASE WHEN slots IS NOT NULL AND taken_count + 1 >= slots THEN 'closed' ELSE status END
            WHERE id = ? AND (slots IS NULL OR taken_count < slots)`,
      params: [sub.task_id],
    },
    ...accrueStmts(
      {
        toId: sub.account_id,
        amount: task.price,
        kind: "accrual",
        reason: `задание «${task.title}»`,
        ref: `task:${task.id}`,
        actorId: input.reviewerId,
        opId: input.opId,
      },
      ts,
    ),
    {
      sql: "INSERT INTO audit_log (ts, actor_id, action, target_id, detail) VALUES (?, ?, 'review', ?, ?)",
      params: [ts, input.reviewerId, input.submissionId, `approved task=${task.id} price=${task.price}`],
    },
  ]);
  if (notify) await notify(sub.account_id, task.price, `задание «${task.title}»`);
  return { ok: true };
}

export async function pendingSubmissions(sql: Sql): Promise<Array<SubmissionRow & { title: string; price: number }>> {
  return sql.all(
    `SELECT s.*, t.title, t.price FROM task_submissions s JOIN tasks t ON t.id = s.task_id
     WHERE s.status = 'pending' ORDER BY s.id LIMIT 200`,
  );
}
