-- Профили, оценки и рынок заданий между участниками.
ALTER TABLE market_lots ADD COLUMN moderation_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE market_lots ADD COLUMN moderation_reason TEXT;
ALTER TABLE market_lots ADD COLUMN moderated_by INTEGER;
ALTER TABLE market_lots ADD COLUMN moderated_at INTEGER;
ALTER TABLE market_lots ADD COLUMN proof_required INTEGER NOT NULL DEFAULT 0;
ALTER TABLE market_lots ADD COLUMN proof_file_id TEXT;

CREATE INDEX idx_market_lots_moderation ON market_lots(moderation_status, id);

CREATE TABLE market_applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lot_id INTEGER NOT NULL REFERENCES market_lots(id),
  applicant_id INTEGER NOT NULL REFERENCES accounts(id),
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','cancelled')) DEFAULT 'pending',
  reviewed_by INTEGER,
  reviewed_at INTEGER,
  reject_reason TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (lot_id, applicant_id)
);
CREATE INDEX idx_market_applications_queue ON market_applications(status, id);

CREATE TABLE market_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lot_id INTEGER NOT NULL REFERENCES market_lots(id),
  order_id INTEGER REFERENCES market_orders(id),
  sender_id INTEGER NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK (kind IN ('text','photo','video')),
  body TEXT,
  file_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_market_messages_thread ON market_messages(lot_id, id);

CREATE TABLE market_ratings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES market_orders(id),
  rater_id INTEGER NOT NULL REFERENCES accounts(id),
  target_id INTEGER NOT NULL REFERENCES accounts(id),
  score INTEGER NOT NULL CHECK (score BETWEEN 1 AND 5),
  kind TEXT NOT NULL CHECK (kind IN ('orders','school')),
  comment TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (order_id, rater_id, target_id, kind)
);
CREATE INDEX idx_market_ratings_target ON market_ratings(target_id, kind);

CREATE TABLE school_ratings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rater_id INTEGER NOT NULL REFERENCES accounts(id),
  target_id INTEGER NOT NULL REFERENCES accounts(id),
  score INTEGER NOT NULL CHECK (score BETWEEN 1 AND 5),
  comment TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (rater_id, target_id)
);
CREATE INDEX idx_school_ratings_target ON school_ratings(target_id);

ALTER TABLE market_orders ADD COLUMN proof_file_id TEXT;
ALTER TABLE market_orders ADD COLUMN delivered_at INTEGER;
ALTER TABLE market_orders ADD COLUMN completed_at INTEGER;
ALTER TABLE market_orders ADD COLUMN dispute_reason TEXT;
ALTER TABLE market_orders ADD COLUMN disputed_by INTEGER;

CREATE INDEX idx_market_orders_status ON market_orders(status, id);
