-- Состояние пошаговых мастеров в D1 вместо KV: KV в итоге-согласованный (до 60 с),
-- из-за чего кнопки мастера читали устаревший шаг. D1 читается из primaries
-- (withSession("first-primary")) — запись видна сразу.
CREATE TABLE wizard_states (
  chat_id INTEGER PRIMARY KEY,
  state TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX idx_wizard_states_expires ON wizard_states(expires_at);
