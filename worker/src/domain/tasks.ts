import type { Sql } from "../types";
import { DomainError } from "../types";
import { accrueChecks, accrueStmts } from "./money";
import type { AccrualOpts } from "./money";
import { audit, auditRich } from "../audit";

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
  if (input.title.trim().length === 0) throw new DomainError("Название задания обязательно");
  if (input.title.length > 200) throw new DomainError("Название задания слишком длинное");
  // S5-F06: значения вне whitelist до валидации цены долетали до CHECK-ограничения
  // БД и роняли запрос в 500. Проверяем явно — DomainError → 400 с понятной причиной.
  const CATEGORIES: TaskRow["category"][] = ["small", "medium", "large"];
  const PROOFS: TaskRow["proof"][] = ["none", "optional", "required"];
  if (!CATEGORIES.includes(input.category)) throw new DomainError("Неизвестная категория задания");
  if (!PROOFS.includes(input.proof)) throw new DomainError("Неизвестный режим подтверждения");
  const [lo, hi] = ranges[input.category];
  if (!Number.isInteger(input.price) || input.price < lo || input.price > hi) {
    throw new DomainError(`Цена задания категории «${input.category}» должна быть в диапазоне ${lo}–${hi} витов`);
  }
  if (input.slots !== null && (!Number.isInteger(input.slots) || input.slots <= 0)) throw new DomainError("Число мест — целое положительное или пусто");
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
  if (r.changes !== 1) throw new DomainError("Не удалось создать задание");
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
  if (input.comment && input.comment.length > 2000) return { ok: false, reason: "Доказательство слишком длинное" };
  const remainingSubs = await pendingSubmissions(sql);
  if (remainingSubs.length >= 200) return { ok: false, reason: "Очередь занята: администрация разбирает отклики, попробуйте позже" };
  const tasks = await sql.all<TaskRow>("SELECT * FROM tasks WHERE id = ? LIMIT 1", input.taskId);
  const task = tasks[0];
  if (!task) return { ok: false, reason: "Задание не найдено" };
  if (task.status !== "open") return { ok: false, reason: "Задание закрыто" };
  if (task.expires_at !== null && task.expires_at <= ts) return { ok: false, reason: "Срок задания истёк" };
  if (task.slots !== null && task.taken_count >= task.slots) return { ok: false, reason: "Места на задании закончились" };
  const photo = input.proofFileId !== null;
  const proofProvided = photo || Boolean(input.comment && input.comment.trim() !== "-");
  if (task.proof === "required" && !proofProvided) return { ok: false, reason: "К этому заданию обязательно подтверждение" };
  const existing = await sql.all<SubmissionRow>(
    "SELECT * FROM task_submissions WHERE task_id = ? AND account_id = ? LIMIT 1",
    input.taskId,
    input.accountId,
  );
  if (existing.length && existing[0]!.status === "pending") return { ok: false, reason: "У вас уже есть отклик на это задание" };
  if (existing.length && existing[0]!.status === "approved") return { ok: false, reason: "Вы уже выполнили это задание" };

  // После отклонения можно откликнуться снова: UNIQUE(task_id, account_id) не позволяет
  // второй INSERT, поэтому возвращаем в pending существующую строку.
  if (existing.length && existing[0]!.status === "rejected") {
    const prev = existing[0]!;
    const u = await sql.run(
      `UPDATE task_submissions
       SET status = 'pending', proof_file_id = ?, comment = ?, reviewed_by = NULL, reviewed_at = NULL,
           reject_reason = NULL, created_at = ?
       WHERE id = ?`,
      input.proofFileId,
      input.comment,
      ts,
      prev.id,
    );
    if (u.changes !== 1) return { ok: false, reason: "Не удалось подать отклик" };
    return { ok: true, submissionId: prev.id };
  }

  const r = await sql.run(
    `INSERT INTO task_submissions (task_id, account_id, status, proof_file_id, comment, created_at)
     VALUES (?, ?, 'pending', ?, ?, ?)`,
    input.taskId,
    input.accountId,
    input.proofFileId,
    input.comment,
    ts,
  );
  if (r.changes !== 1) return { ok: false, reason: "Не удалось подать отклик" };
  const rows = await sql.all<SubmissionRow>("SELECT id FROM task_submissions ORDER BY id DESC LIMIT 1");
  return { ok: true, submissionId: rows[0]!.id };
}

/**
 * Приёмка задания: одна транзакция — статус отклика, счётчик мест, начисление, аудит.
 * Повторное одобрение отклоняется; места не уходят в минус.
 */
export async function reviewSubmission(
  sql: Sql,
  opts: AccrualOpts,
  input: { submissionId: number; approve: boolean; rejectReason: string | null; reviewerId: number; opId: string },
  ts: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const subs = await sql.all<SubmissionRow>("SELECT * FROM task_submissions WHERE id = ? LIMIT 1", input.submissionId);
  const sub = subs[0];
  if (!sub) return { ok: false, reason: "Отклик не найден" };
  if (sub.status !== "pending") return { ok: false, reason: "Отклик уже разобран" };

  const tasks = await sql.all<TaskRow>("SELECT * FROM tasks WHERE id = ? LIMIT 1", sub.task_id);
  const task = tasks[0]!;

  if (!input.approve) {
    if (!input.rejectReason) throw new DomainError("При отклонении обязательна причина");
    await sql.run(
      "UPDATE task_submissions SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, reject_reason = ? WHERE id = ? AND status = 'pending'",
      input.reviewerId,
      ts,
      input.rejectReason,
      input.submissionId,
    );
    await auditRich(sql, ts, input.reviewerId, "review", input.submissionId, `rejected: ${input.rejectReason}`, { submission_id: input.submissionId, task_id: sub.task_id, approve: false, reason: input.rejectReason });
    return { ok: true };
  }

  // F-032: guard-триггеры БД (миграция 0007) прерывают весь batch, если отклик
  // не одобрен или очередь уже содержит этот submission_id. Исключение batch =
  // проигранная гонка/повтор, а не фантомный commit (урок AGENTS.md §33).
  let results;
  try {
    results = await sql.batch([
      {
        sql: `UPDATE task_submissions SET status = 'approved', reviewed_by = ?, reviewed_at = ?
              WHERE id = ? AND status = 'pending'
                AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status = 'open' AND (slots IS NULL OR taken_count < slots))`,
        params: [input.reviewerId, ts, input.submissionId, sub.task_id],
      },
      {
        sql: `UPDATE tasks SET taken_count = taken_count + 1,
                     status = CASE WHEN slots IS NOT NULL AND taken_count + 1 >= slots THEN 'closed' ELSE status END
              WHERE id = ? AND status = 'open' AND (slots IS NULL OR taken_count < slots)`,
        params: [sub.task_id],
      },
      { sql: "INSERT INTO task_reward_queue (submission_id, status, created_at) VALUES (?, 'pending', ?)", params: [input.submissionId, ts] },
      { sql: "INSERT INTO audit_log (ts, actor_id, action, target_id, detail, detail_json) VALUES (?, ?, 'review', ?, ?, ?)", params: [ts, input.reviewerId, input.submissionId, `approved task=${task.id} price=${task.price}; reward queued`, JSON.stringify({ submission_id: input.submissionId, task_id: task.id, price: task.price, approve: true })] },
    ]);
  } catch {
    // Сработал триггер (отклик не одобрен в этой транзакции, дубль очереди,
    // UNIQUE op_id) — batch откатился целиком, денег и очередей нет.
    return { ok: false, reason: "Отклик уже разобран или места закончились" };
  }
  if (results[0]?.changes !== 1 || results[1]?.changes !== 1) return { ok: false, reason: "Отклик уже разобран или места закончились" };
  return { ok: true };
}

export interface TaskRewardQueueRow {
  id: number;
  submission_id: number;
  status: "pending" | "granted";
  created_at: number;
  granted_at: number | null;
  granted_by: number | null;
}

export async function pendingTaskRewards(sql: Sql): Promise<Array<TaskRewardQueueRow & { account_id: number; task_id: number; title: string; price: number; proof_file_id: string | null; comment: string | null }>> {
  return sql.all(
    `SELECT q.*, s.account_id, s.proof_file_id, s.comment, t.id AS task_id, t.title, t.price
     FROM task_reward_queue q JOIN task_submissions s ON s.id = q.submission_id JOIN tasks t ON t.id = s.task_id
     WHERE q.status = 'pending' ORDER BY q.id LIMIT 200`,
  );
}

/** Только owner проводит начисление после решения модератора. */
export async function grantApprovedTaskReward(
  sql: Sql,
  opts: AccrualOpts,
  input: { submissionId: number; ownerId: number },
  ts: number,
): Promise<{ ok: true; accountId: number; amount: number } | { ok: false; reason: string }> {
  const owners = await sql.all<{ role: string }>("SELECT role FROM accounts WHERE id = ? AND deleted_at IS NULL", input.ownerId);
  if (owners[0]?.role !== "owner") throw new DomainError("Начисление за задание доступно только владельцу", 403);
  // F-032: награда платится только за ОДОБРЕННЫЙ отклик — JOIN-проверка статуса,
  // сиротская строка очереди (если бы появилась) не проходит.
  const rows = await sql.all<{ status: string; sub_status: string; account_id: number; price: number; task_id: number; title: string }>(
    `SELECT q.status, s.status AS sub_status, s.account_id, t.price, t.id AS task_id, t.title
     FROM task_reward_queue q JOIN task_submissions s ON s.id = q.submission_id JOIN tasks t ON t.id = s.task_id
     WHERE q.submission_id = ?`, input.submissionId,
  );
  const reward = rows[0];
  if (!reward) return { ok: false, reason: "Начисление не найдено" };
  if (reward.sub_status !== "approved") return { ok: false, reason: "Отклик не одобрен — начисление невозможно" };
  if (reward.status !== "pending") return { ok: false, reason: "Начисление уже проведено" };
  // Награда за одобренное задание выплачивается всегда: капы ограничивают эмиссию
  // по кодам, но не обещанную награду за выполненную работу. Счётчики суточных/
  // месячных лимитов она тоже не занимает (F-036, решение владельца 18.10).

  // F-031: канонический op_id без поверхности вызова и без актора — бот и API
  // больше не могут провести одну награду дважды (UNIQUE op_id + триггер 0007
  // прерывают второй batch целиком, фантомного commit нет).
  const opId = `task-reward:submission:${input.submissionId}`;
  try {
    const results = await sql.batch([
      { sql: "UPDATE task_reward_queue SET status = 'granted', granted_at = ?, granted_by = ? WHERE submission_id = ? AND status = 'pending'", params: [ts, input.ownerId, input.submissionId] },
      ...accrueStmts({ toId: reward.account_id, amount: reward.price, kind: "accrual", reason: `задание «${reward.title}»`, ref: `task:${reward.task_id}:submission:${input.submissionId}`, actorId: input.ownerId, opId, countCaps: false }, ts),
      { sql: "INSERT INTO audit_log (ts, actor_id, action, target_id, detail, detail_json) VALUES (?, ?, 'task_reward_grant', ?, ?, ?)", params: [ts, input.ownerId, reward.account_id, `submission=${input.submissionId} task=${reward.task_id} amount=${reward.price}`, JSON.stringify({ submission_id: input.submissionId, task_id: reward.task_id, amount: reward.price, account_id: reward.account_id })] },
    ]);
    return results[0]?.changes === 1 ? { ok: true, accountId: reward.account_id, amount: reward.price } : { ok: false, reason: "Начисление уже проведено" };
  } catch {
    // Дубль op_id или сработал guard-триггер — batch откатился целиком.
    return { ok: false, reason: "Начисление уже проведено" };
  }
}

export async function pendingSubmissions(sql: Sql): Promise<Array<SubmissionRow & { title: string; price: number }>> {
  return sql.all(
    `SELECT s.*, t.title, t.price FROM task_submissions s JOIN tasks t ON t.id = s.task_id
     WHERE s.status = 'pending' ORDER BY s.id LIMIT 200`,
  );
}
