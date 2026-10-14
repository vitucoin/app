-- Тестовая эмиссия (/testgrant) — отдельный вид записи журнала.
-- Раньше она писала kind='bonus' и засоряла сезонный кап эмиссии
-- (счётчик суммирует 'accrual' и 'bonus'), блокируя реальные коды и задания.
-- SQLite не умеет менять CHECK на месте, поэтому таблица пересоздаётся
-- с полным переносом данных, индексов и триггеров.

CREATE TABLE ledger_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('transfer','accrual','purchase','treasury_in','treasury_out','burn','refund','correction','bonus','test_grant')),
  from_id INTEGER,
  to_id INTEGER,
  amount INTEGER NOT NULL CHECK (amount > 0),
  reason TEXT,
  ref TEXT,
  actor_id INTEGER,
  op_id TEXT NOT NULL UNIQUE
);

INSERT INTO ledger_new (id, ts, kind, from_id, to_id, amount, reason, ref, actor_id, op_id)
SELECT id, ts, kind, from_id, to_id, amount, reason, ref, actor_id, op_id FROM ledger;

DROP TABLE ledger;

ALTER TABLE ledger_new RENAME TO ledger;

CREATE INDEX idx_ledger_ts ON ledger(ts);
CREATE INDEX idx_ledger_from ON ledger(from_id);
CREATE INDEX idx_ledger_to ON ledger(to_id);
CREATE INDEX idx_ledger_ref ON ledger(ref);

CREATE TRIGGER ledger_no_update BEFORE UPDATE ON ledger
BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;

CREATE TRIGGER ledger_no_delete BEFORE DELETE ON ledger
BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
