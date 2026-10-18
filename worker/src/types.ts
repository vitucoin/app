export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  ADMIN_KEY: string;
  TEST_MODE?: string;
  /** Имя бота контура (@username без @) — deep-link QR в API (F-007). */
  BOT_USERNAME?: string;
  /** Короткий git-sha деплоя (--var BUILD_VERSION из CI) — версия в /api/health. */
  BUILD_VERSION?: string;
  /** Только локальная разработка: базовый адрес API Telegram (мок). В проде не задан. */
  TG_API_ROOT?: string;
}

export interface SqlResult {
  changes: number;
}

export interface Stmt {
  sql: string;
  params: unknown[];
}

/** Минимальный интерфейс доступа к SQLite: D1 в воркере, node:sqlite в тестах. */
export interface Sql {
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  run(sql: string, ...params: unknown[]): Promise<SqlResult>;
  batch(stmts: Stmt[]): Promise<SqlResult[]>;
}

/** Уведомление о зачислении витов участнику. fromId заполняется для переводов — чтобы назвать отправителя. */
export interface CreditNotice {
  accountId: number;
  amount: number;
  reason: string;
  fromId?: number | null;
}

export type CreditNotifier = (notice: CreditNotice) => Promise<void>;

export function d1Sql(db: D1Database): Sql {
  return {
    async all<T>(sql: string, ...params: unknown[]) {
      const r = await db.prepare(sql).bind(...params).all<T>();
      return r.results ?? [];
    },
    async run(sql: string, ...params: unknown[]) {
      const r = await db.prepare(sql).bind(...params).run();
      return { changes: r.meta.changes ?? 0 };
    },
    async batch(stmts: Stmt[]) {
      const rs = await db.batch(stmts.map((s) => db.prepare(s.sql).bind(...s.params)));
      return rs.map((r) => ({ changes: r.meta.changes ?? 0 }));
    },
  };
}

/** Ошибка домена: сообщение можно показать пользователю. status — HTTP-код ответа API. */
export class DomainError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

export interface AccountRow {
  id: number;
  kind: string;
  tg_id: number | null;
  login: string | null;
  nick: string | null;
  tg_username: string | null;
  role: string;
  is_duty: number;
  frozen_at: number | null;
  frozen_reason: string | null;
  deleted_at: number | null;
  created_at: number;
}

export interface LedgerRow {
  id: number;
  ts: number;
  kind: string;
  from_id: number | null;
  to_id: number | null;
  amount: number;
  reason: string | null;
  ref: string | null;
  actor_id: number | null;
  op_id: string;
}
