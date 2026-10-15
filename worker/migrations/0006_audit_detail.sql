-- Подробные логи: структурированные подробности действий администрации и денег.
-- Человекочитаемая строка остаётся в detail (её читают в отчётах), а meta-объект
-- дублируется в detail_json для машинного разбора. Журнал операций (ledger)
-- не трогаем: он неизменяем и полон сам по себе.
ALTER TABLE audit_log ADD COLUMN detail_json TEXT;

CREATE INDEX idx_audit_log_action ON audit_log(action, id);
CREATE INDEX idx_audit_log_ts ON audit_log(ts);
