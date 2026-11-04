import type { Sql } from "../types";
import { DomainError } from "../types";
import { audit, auditRich } from "../audit";

export interface ReportRow {
  id: number;
  number: string;
  account_id: number;
  tag: string;
  text: string | null;
  ref_kind: string | null;
  ref_id: number | null;
  status: "new" | "in_progress" | "answered" | "closed";
  answer: string | null;
  answered_by: number | null;
  answered_at: number | null;
  created_at: number;
}

export async function createReport(
  sql: Sql,
  input: { accountId: number; tag: string; text: string | null; refKind: string | null; refId: number | null },
  ts: number,
): Promise<ReportRow> {
  if (!input.tag) throw new DomainError("Сначала выберите тэг обращения");
  // S5-F08: ограничение длины — без него запрос с мегабайтным text писался в БД
  // и расходился рассылкой админам.
  if (input.tag.length > 50) throw new DomainError("Слишком длинный тэг обращения");
  if (input.text && input.text.length > 2000) throw new DomainError("Текст обращения слишком длинный (максимум 2000 символов)");
  const r = await sql.run(
    `INSERT INTO reports (number, account_id, tag, text, ref_kind, ref_id, status, created_at)
     VALUES ((SELECT 'R-' || printf('%06d', COALESCE(MAX(id),0)+1) FROM reports), ?, ?, ?, ?, ?, 'new', ?)`,
    input.accountId,
    input.tag,
    input.text,
    input.refKind,
    input.refId,
    ts,
  );
  if (r.changes !== 1) throw new DomainError("Не удалось создать обращение");
  const rows = await sql.all<ReportRow>("SELECT * FROM reports ORDER BY id DESC LIMIT 1");
  return rows[0]!;
}

export async function answerReport(
  sql: Sql,
  input: { reportId: number; answer: string; byId: number },
  ts: number,
): Promise<ReportRow> {
  if (!input.answer) throw new DomainError("Ответ не может быть пустым");
  const r = await sql.run(
    "UPDATE reports SET status = 'answered', answer = ?, answered_by = ?, answered_at = ? WHERE id = ? AND status IN ('new','in_progress')",
    input.answer,
    input.byId,
    ts,
    input.reportId,
  );
  if (r.changes !== 1) throw new DomainError("Обращение не найдено");
  await auditRich(sql, ts, input.byId, "report_answer", input.reportId, input.answer, { report_id: input.reportId, answer: input.answer });
  const rows = await sql.all<ReportRow>("SELECT * FROM reports WHERE id = ? LIMIT 1", input.reportId);
  return rows[0]!;
}

export async function claimReport(sql: Sql, reportId: number, byId: number, ts: number): Promise<ReportRow> {
  const r = await sql.run("UPDATE reports SET status = 'in_progress' WHERE id = ? AND status = 'new'", reportId);
  if (r.changes !== 1) throw new DomainError("Обращение уже взято в работу или закрыто");
  await audit(sql, ts, byId, "report_claim", reportId, null);
  const rows = await sql.all<ReportRow>("SELECT * FROM reports WHERE id = ?", reportId);
  return rows[0]!;
}

export async function closeReport(sql: Sql, reportId: number, byId: number, ts: number): Promise<ReportRow> {
  const r = await sql.run("UPDATE reports SET status = 'closed' WHERE id = ? AND status IN ('new','in_progress','answered')", reportId);
  if (r.changes !== 1) throw new DomainError("Обращение уже закрыто или не найдено");
  await audit(sql, ts, byId, "report_close", reportId, null);
  const rows = await sql.all<ReportRow>("SELECT * FROM reports WHERE id = ?", reportId);
  return rows[0]!;
}

export async function listReports(sql: Sql, status: string | null, tag: string | null = null, page = 0, pageSize = 10): Promise<ReportRow[]> {
  const where = [status ? "status = ?" : "1=1", tag ? "tag = ?" : "1=1"].join(" AND ");
  const params = [ ...(status ? [status] : []), ...(tag ? [tag] : []), pageSize, Math.max(0, page) * pageSize ];
  return sql.all<ReportRow>(`SELECT * FROM reports WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, ...params);
}

/**
 * Очередь модерации: новые жалобы плюс взятые в работу. Взятая в работу жалоба
 * не должна пропадать из очереди — иначе админ выходит из карточки и не может
 * вернуться к ней (кнопка «Назад» ведёт в список, где её уже нет).
 */
export async function listOpenReports(sql: Sql, tag: string | null = null, page = 0, pageSize = 10): Promise<ReportRow[]> {
  const where = ["status IN ('new','in_progress')", tag ? "tag = ?" : "1=1"].join(" AND ");
  const params = [...(tag ? [tag] : []), pageSize, Math.max(0, page) * pageSize];
  return sql.all<ReportRow>(`SELECT * FROM reports WHERE ${where} ORDER BY CASE status WHEN 'new' THEN 0 ELSE 1 END DESC, id DESC LIMIT ? OFFSET ?`, ...params);
}

export async function reportsOf(sql: Sql, accountId: number): Promise<ReportRow[]> {
  return sql.all<ReportRow>("SELECT * FROM reports WHERE account_id = ? ORDER BY id DESC LIMIT 100", accountId);
}

export async function reportByNumber(sql: Sql, number: string): Promise<ReportRow | null> {
  const rows = await sql.all<ReportRow>("SELECT * FROM reports WHERE number = ? LIMIT 1", number);
  return rows[0] ?? null;
}
