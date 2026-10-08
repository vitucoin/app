-- ViTuCoin: базовая схема. Журнал неизменяем, баланс — кэш с защитой триггером.

CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('user','treasury','burn')) DEFAULT 'user',
  tg_id INTEGER UNIQUE,
  login TEXT UNIQUE,
  nick TEXT,
  tg_username TEXT,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','user')) DEFAULT 'user',
  is_duty INTEGER NOT NULL DEFAULT 0,
  frozen_at INTEGER,
  frozen_reason TEXT,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('transfer','accrual','purchase','treasury_in','treasury_out','burn','refund','correction','bonus')),
  from_id INTEGER,
  to_id INTEGER,
  amount INTEGER NOT NULL CHECK (amount > 0),
  reason TEXT,
  ref TEXT,
  actor_id INTEGER,
  op_id TEXT NOT NULL UNIQUE
);

CREATE INDEX idx_ledger_ts ON ledger(ts);
CREATE INDEX idx_ledger_from ON ledger(from_id);
CREATE INDEX idx_ledger_to ON ledger(to_id);
CREATE INDEX idx_ledger_ref ON ledger(ref);

CREATE TABLE balances (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id),
  balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
  updated_at INTEGER NOT NULL
);

CREATE TABLE ops (
  update_id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  kind TEXT
);

CREATE TABLE codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('qr','promo')),
  value INTEGER NOT NULL CHECK (value > 0),
  max_activations INTEGER NOT NULL CHECK (max_activations > 0),
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  label TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE code_activations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_id INTEGER NOT NULL REFERENCES codes(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  amount INTEGER NOT NULL,
  is_new_user INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  UNIQUE (code_id, account_id)
);

CREATE TABLE accrual_counters (
  account_id INTEGER NOT NULL,
  period TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, period)
);

CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  price INTEGER NOT NULL CHECK (price > 0),
  category TEXT NOT NULL CHECK (category IN ('small','medium','large')),
  proof TEXT NOT NULL CHECK (proof IN ('none','optional','required')) DEFAULT 'optional',
  slots INTEGER,
  taken_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('open','closed')) DEFAULT 'open',
  expires_at INTEGER,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE task_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')) DEFAULT 'pending',
  proof_file_id TEXT,
  comment TEXT,
  reviewed_by INTEGER,
  reviewed_at INTEGER,
  reject_reason TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (task_id, account_id)
);

CREATE TABLE reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL UNIQUE,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  tag TEXT NOT NULL,
  text TEXT,
  ref_kind TEXT,
  ref_id INTEGER,
  status TEXT NOT NULL CHECK (status IN ('new','in_progress','answered','closed')) DEFAULT 'new',
  answer TEXT,
  answered_by INTEGER,
  answered_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by INTEGER
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor_id INTEGER,
  action TEXT NOT NULL,
  target_id INTEGER,
  detail TEXT
);

-- Рынок услуг: схема закладывается сразу, код в MVP её не использует.
CREATE TABLE market_lots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('offer','want')),
  title TEXT NOT NULL,
  description TEXT,
  price INTEGER NOT NULL CHECK (price > 0),
  author_id INTEGER NOT NULL REFERENCES accounts(id),
  status TEXT NOT NULL CHECK (status IN ('open','closed')) DEFAULT 'open',
  created_at INTEGER NOT NULL
);

CREATE TABLE market_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lot_id INTEGER NOT NULL REFERENCES market_lots(id),
  buyer_id INTEGER NOT NULL REFERENCES accounts(id),
  seller_id INTEGER NOT NULL REFERENCES accounts(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  fee INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('created','held','delivered','released','refunded','disputed')) DEFAULT 'created',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Журнал только на добавление.
CREATE TRIGGER ledger_no_update BEFORE UPDATE ON ledger
BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;

CREATE TRIGGER ledger_no_delete BEFORE DELETE ON ledger
BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;

-- Отрицательный баланс невозможен: прерывает всю транзакцию.
CREATE TRIGGER balances_no_negative BEFORE UPDATE ON balances
WHEN NEW.balance < 0
BEGIN SELECT RAISE(ABORT, 'insufficient funds'); END;

CREATE TRIGGER balances_no_negative_insert BEFORE INSERT ON balances
WHEN NEW.balance < 0
BEGIN SELECT RAISE(ABORT, 'insufficient funds'); END;
