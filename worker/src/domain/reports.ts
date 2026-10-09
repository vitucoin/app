import type { Sql } from "../types";
import { DomainError } from "../types";
import { audit } from "../audit";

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
  if (!input.tag) throw new DomainError("сначала выберите тэг обращения");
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
  if (r.changes !== 1) throw new DomainError("не удалось создать обращение");
  const rows = await sql.all<ReportRow>("SELECT * FROM reports ORDER BY id DESC LIMIT 1");
  return rows[0]!;
}

export async function answerReport(
  sql: Sql,
  input: { reportId: number; answer: string; byId: number },
  ts: number,
): Promise<ReportRow> {
  if (!input.answer) throw new DomainError("ответ не может быть пустым");
  const r = await sql.run(
    "UPDATE reports SET status = 'answered', answer = ?, answered_by = ?, answered_at = ? WHERE id = ?",
    input.answer,
    input.byId,
    ts,
    input.reportId,
  );
  if (r.changes !== 1) throw new DomainError("обращение не найдено");
  await audit(sql, ts, input.byId, "report_answer", input.reportId, input.answer);
  const rows = await sql.all<ReportRow>("SELECT * FROM reports WHERE id = ? LIMIT 1", input.reportId);
  return rows[0]!;
}

export async function listReports(sql: Sql, status: string | null): Promise<ReportRow[]> {
  if (status) return sql.all<ReportRow>("SELECT * FROM reports WHERE status = ? ORDER BY id DESC LIMIT 200", status);
  return sql.all<ReportRow>("SELECT * FROM reports ORDER BY id DESC LIMIT 200");
}

export async function reportsOf(sql: Sql, accountId: number): Promise<ReportRow[]> {
  return sql.all<ReportRow>("SELECT * FROM reports WHERE account_id = ? ORDER BY id DESC LIMIT 100", accountId);
}

export async function reportByNumber(sql: Sql, number: string): Promise<ReportRow | null> {
  const rows = await sql.all<ReportRow>("SELECT * FROM reports WHERE number = ? LIMIT 1", number);
  return rows[0] ?? null;
}
