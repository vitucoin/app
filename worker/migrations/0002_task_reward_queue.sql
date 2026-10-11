-- Очередь начислений за одобренные задания.
-- Уникальность submission_id не допускает повторного начисления.
CREATE TABLE task_reward_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id INTEGER NOT NULL UNIQUE REFERENCES task_submissions(id),
  status TEXT NOT NULL CHECK (status IN ('pending','granted')) DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  granted_at INTEGER,
  granted_by INTEGER REFERENCES accounts(id)
);

CREATE INDEX idx_task_reward_queue_status ON task_reward_queue(status, id);

CREATE TRIGGER task_reward_queue_no_delete BEFORE DELETE ON task_reward_queue
BEGIN SELECT RAISE(ABORT, 'task reward queue is append-only'); END;

CREATE TRIGGER task_reward_queue_no_reset BEFORE UPDATE ON task_reward_queue
WHEN OLD.status = 'granted' OR NEW.status != 'granted'
BEGIN SELECT RAISE(ABORT, 'task reward queue status is forward-only'); END;
