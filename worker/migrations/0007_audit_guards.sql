-- Аудит 18.10.2026: защита денежных инвариантов на уровне БД.
-- Общий паттерн fixes F-031/F-032/F-033/F-034: guard-триггер RAISE(ABORT)
-- вместо post-check «после коммита batch» (фантомный commit, урок AGENTS.md §33).

-- F-002: INSERT OR REPLACE не вызывает BEFORE DELETE-триггеры и молча
-- переписывал строки журнала. Дубликат op_id теперь прерывает любую вставку,
-- включая REPLACE: журнал неизменяем на уровне движка.
CREATE TRIGGER ledger_no_replace BEFORE INSERT ON ledger
WHEN EXISTS (SELECT 1 FROM ledger WHERE op_id = NEW.op_id)
BEGIN SELECT RAISE(ABORT, 'ledger is append-only: op_id already exists'); END;

-- F-041: целочисленность витов защищена БД, а не только проверками JS.
CREATE TRIGGER ledger_integer_amount BEFORE INSERT ON ledger
WHEN typeof(NEW.amount) <> 'integer'
BEGIN SELECT RAISE(ABORT, 'ledger amount must be integer'); END;

-- F-002: очередь наград так же защищена от REPLACE (сброс granted на pending
-- позволял повторно выплатить награду).
CREATE TRIGGER task_reward_queue_no_replace BEFORE INSERT ON task_reward_queue
WHEN EXISTS (SELECT 1 FROM task_reward_queue WHERE submission_id = NEW.submission_id)
BEGIN SELECT RAISE(ABORT, 'task reward queue: submission already queued'); END;

-- F-032: строка очереди наград может появиться только для ОДОБРЕННОГО отклика.
-- Раньше guard-UPDATEbatch коммитил INSERT очереди даже при changes=0
-- (отклик отклонён или места закончились) — награда платилась из воздуха.
CREATE TRIGGER task_reward_queue_approved_only BEFORE INSERT ON task_reward_queue
WHEN NOT EXISTS (SELECT 1 FROM task_submissions WHERE id = NEW.submission_id AND status = 'approved')
BEGIN SELECT RAISE(ABORT, 'task reward queue requires approved submission'); END;

CREATE TRIGGER task_reward_queue_grant_approved_only BEFORE UPDATE ON task_reward_queue
WHEN NEW.status = 'granted'
  AND NOT EXISTS (SELECT 1 FROM task_submissions WHERE id = NEW.submission_id AND status = 'approved')
BEGIN SELECT RAISE(ABORT, 'task reward grant requires approved submission'); END;

-- F-034: один активный заказ на лот. Две параллельно одобренные заявки
-- одного лота раньше списывали эскроу с заказчика дважды.
CREATE UNIQUE INDEX idx_market_orders_one_active_per_lot
ON market_orders(lot_id) WHERE status IN ('held','delivered','disputed');

-- F-034: held-заказ создаётся только под ОДОБРЕННУЮ заявку (лот, исполнитель)
-- и только пока лот открыт. Закрывает гонки approve|approve (две заявки одного
-- лота — вместе с уникальным индексом выше), approve|reject (заявка отклонена
-- между pre-check и batch) и approve|closeMarketLot: вставку прерывает триггер,
-- весь batch откатывается, деньги не двигаются (вместо фантомного commit).
CREATE TRIGGER market_orders_hold_requires_application BEFORE INSERT ON market_orders
WHEN NEW.status = 'held' AND NOT EXISTS (
  SELECT 1 FROM market_applications a
  WHERE a.lot_id = NEW.lot_id AND a.applicant_id = NEW.seller_id AND a.status = 'approved'
)
BEGIN SELECT RAISE(ABORT, 'market hold requires approved application'); END;

CREATE TRIGGER market_orders_hold_requires_open_lot BEFORE INSERT ON market_orders
WHEN NEW.status = 'held' AND NOT EXISTS (
  SELECT 1 FROM market_lots l
  WHERE l.id = NEW.lot_id AND l.status = 'open' AND l.moderation_status = 'approved'
)
BEGIN SELECT RAISE(ABORT, 'market hold requires open lot'); END;

-- F-033: закрытие заказа — только легальными переходами, без guard'а в WHERE.
-- Статусный UPDATE в confirm/resolve больше не «молча 0 строк»: нелегальный
-- переход прерывает batch целиком, поэтому выплата не может закоммититься
-- без смены статуса (фантомный commit) и наоборот.
CREATE TRIGGER market_orders_release_guard BEFORE UPDATE ON market_orders
WHEN NEW.status = 'released' AND OLD.status NOT IN ('delivered','disputed')
BEGIN SELECT RAISE(ABORT, 'market order release requires delivered or disputed status'); END;

CREATE TRIGGER market_orders_refund_guard BEFORE UPDATE ON market_orders
WHEN NEW.status = 'refunded' AND OLD.status != 'disputed'
BEGIN SELECT RAISE(ABORT, 'market order refund requires disputed status'); END;

-- F-033: одно закрытие на заказ. Если выплата или возврат уже записаны в журнал,
-- любой повторный settle-переход прерывается — batch откатывается целиком.
-- (Раньше confirm и resolve использовали разные op_id, UNIQUE ledger не ловил
-- двойную выплату; теперь op_id канонический, а этот триггер — второй рубеж.)
CREATE TRIGGER market_orders_single_settlement BEFORE UPDATE ON market_orders
WHEN NEW.status IN ('released','refunded')
  AND EXISTS (SELECT 1 FROM ledger WHERE op_id IN ('market:payout:' || NEW.id, 'market:refund:' || NEW.id))
BEGIN SELECT RAISE(ABORT, 'market order already settled'); END;

-- F-030: индексы админ-очередей (запросы шли полным сканом).
CREATE INDEX idx_task_submissions_status ON task_submissions(status, id);
CREATE INDEX idx_reports_status ON reports(status, id);
CREATE INDEX idx_market_lots_open ON market_lots(status, moderation_status, id);

-- F-010/F-039: материализованный счётчик эмиссии сезона вместо SCAN ledger
-- на каждой активации кода. «Сезон» — весь срок работы системы (DECISIONS 18.10).
-- Учитываются accrual и bonus, исключаются test_grant и legacy-тестовые записи.
CREATE TABLE season_counter (
  id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  total INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER
);

INSERT INTO season_counter (id, total)
SELECT 1, COALESCE(SUM(amount), 0) FROM ledger
WHERE kind IN ('accrual','bonus') AND (reason IS NULL OR reason != 'тестовое начисление');
