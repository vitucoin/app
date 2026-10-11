-- Очередь начислений за одобренные задания. Статус можно только продвигать.
CREATE TABLE task_reward_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id INTEGER NOT NULL UNIQUE REFERENCES task_submissions(id),
  status TEXT NOT NULL CHECK (status IN ('pending','granted')) DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  granted_at INTEGER,
  granted_by INTEGER REFERENCES accounts(id)
);

CREATE TRIGGER task_submission_approve_has_slot
BEFORE UPDATE OF status ON task_submissions
WHEN OLD.status = 'pending' AND NEW.status = 'approved'
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM tasks WHERE id = NEW.task_id AND status = 'open' AND (slots IS NULL OR taken_count < slots)
  ) THEN RAISE(ABORT, 'task has no available slots') END;
END;

CREATE TRIGGER task_submission_approve_takes_slot
AFTER UPDATE OF status ON task_submissions
WHEN OLD.status = 'pending' AND NEW.status = 'approved'
BEGIN
  UPDATE tasks SET taken_count = taken_count + 1,
    status = CASE WHEN slots IS NOT NULL AND taken_count + 1 >= slots THEN 'closed' ELSE status END
  WHERE id = NEW.task_id;
END;

CREATE TRIGGER task_reward_queue_no_delete BEFORE DELETE ON task_reward_queue
BEGIN SELECT RAISE(ABORT, 'task reward queue is append-only'); END;

CREATE TRIGGER task_reward_queue_only_after_approval
BEFORE INSERT ON task_reward_queue
WHEN NOT EXISTS (SELECT 1 FROM task_submissions WHERE id = NEW.submission_id AND status = 'approved')
BEGIN SELECT RAISE(ABORT, 'only approved submissions can be queued'); END;

CREATE TRIGGER task_reward_queue_immutable BEFORE UPDATE ON task_reward_queue
WHEN OLD.status = 'granted' OR NEW.status != 'granted'
BEGIN SELECT RAISE(ABORT, 'task reward queue status is forward-only'); END;
