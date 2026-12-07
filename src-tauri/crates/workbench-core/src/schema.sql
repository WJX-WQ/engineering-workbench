-- 工程工作台 SQLite schema。金额均为整数分；日期 YYYY-MM-DD；时间 ISO 8601。
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE CHECK(length(trim(name)) BETWEEN 1 AND 120),
  location TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed')),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS memos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 120),
  content TEXT NOT NULL DEFAULT '' CHECK(length(content) <= 10000),
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_memos_updated ON memos(updated_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS idx_memos_project_updated ON memos(project_id,updated_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE CHECK(length(trim(name)) BETWEEN 1 AND 120),
  category TEXT NOT NULL DEFAULT '', -- 多品类使用逗号分隔，如 钢筋,五金
  contact TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  tax_no TEXT NOT NULL DEFAULT '',
  bank_account TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused')),
  note TEXT NOT NULL DEFAULT '',
  is_favorite INTEGER NOT NULL DEFAULT 1 CHECK(is_favorite IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS material_prices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  material_name TEXT NOT NULL CHECK(length(trim(material_name)) BETWEEN 1 AND 160),
  category TEXT NOT NULL DEFAULT '' CHECK(length(category) <= 120),
  specification TEXT NOT NULL DEFAULT '' CHECK(length(specification) <= 160),
  brand TEXT NOT NULL DEFAULT '' CHECK(length(brand) <= 120),
  unit TEXT NOT NULL CHECK(length(trim(unit)) BETWEEN 1 AND 40),
  unit_price INTEGER NOT NULL CHECK(typeof(unit_price) = 'integer' AND unit_price > 0 AND unit_price <= 9000000000000),
  quote_date TEXT NOT NULL,
  tax_status TEXT NOT NULL DEFAULT 'unspecified' CHECK(tax_status IN ('included','excluded','unspecified')),
  notes TEXT NOT NULL DEFAULT '' CHECK(length(notes) <= 10000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_material_prices_supplier_date ON material_prices(supplier_id,quote_date DESC,id DESC);
CREATE INDEX IF NOT EXISTS idx_material_prices_signature_date ON material_prices(supplier_id,material_name,specification,brand,unit,tax_status,quote_date DESC,id DESC);

CREATE TABLE IF NOT EXISTS contracts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL UNIQUE CHECK(length(trim(number)) BETWEEN 1 AND 80),
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 160),
  type TEXT NOT NULL CHECK(type IN ('construction','procurement','subcontract','lease')),
  counterparty TEXT NOT NULL,
  party_a TEXT NOT NULL DEFAULT '',
  party_b TEXT NOT NULL DEFAULT '',
  amount INTEGER NOT NULL CHECK(typeof(amount) = 'integer' AND amount > 0 AND amount <= 9000000000000),
  sign_date TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL CHECK(end_date >= start_date),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','terminated')),
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  supplier_id INTEGER REFERENCES suppliers(id) ON DELETE RESTRICT,
  attachment_url TEXT,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS contract_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL DEFAULT '',
  direction TEXT NOT NULL CHECK(direction IN ('receivable','payable')),
  amount INTEGER NOT NULL CHECK(typeof(amount) = 'integer' AND amount > 0 AND amount <= 9000000000000),
  planned_date TEXT NOT NULL,
  actual_date TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','received','overdue')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('income','expense')),
  amount INTEGER NOT NULL CHECK(typeof(amount) = 'integer' AND amount > 0 AND amount <= 9000000000000),
  category TEXT NOT NULL CHECK(category IN ('工程款','材料款','人工费','办公费','其他')),
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  contract_id INTEGER REFERENCES contracts(id) ON DELETE RESTRICT,
  supplier_id INTEGER REFERENCES suppliers(id) ON DELETE RESTRICT,
  payment_id INTEGER REFERENCES contract_payments(id) ON DELETE RESTRICT,
  counterparty TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  voucher_url TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_tx_project_date ON transactions(project_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_tx_contract ON transactions(contract_id);
CREATE INDEX IF NOT EXISTS idx_tx_supplier ON transactions(supplier_id);
CREATE INDEX IF NOT EXISTS idx_tx_payment ON transactions(payment_id);
CREATE INDEX IF NOT EXISTS idx_contract_end ON contracts(status,end_date);
CREATE INDEX IF NOT EXISTS idx_contract_project ON contracts(project_id);
CREATE INDEX IF NOT EXISTS idx_contract_supplier ON contracts(supplier_id,type);
CREATE INDEX IF NOT EXISTS idx_payment_due ON contract_payments(planned_date,direction);
CREATE INDEX IF NOT EXISTS idx_payment_contract ON contract_payments(contract_id);

-- settled_amount/remaining_amount 以当前流水计算。status 的逾期状态由 API 按业务日期计算。
CREATE VIEW IF NOT EXISTS payment_balances AS
SELECT p.*,
  COALESCE((SELECT SUM(t.amount) FROM transactions t WHERE t.payment_id = p.id),0) AS settled_amount,
  p.amount - COALESCE((SELECT SUM(t.amount) FROM transactions t WHERE t.payment_id = p.id),0) AS remaining_amount,
  (SELECT MAX(t.date) FROM transactions t WHERE t.payment_id = p.id) AS last_transaction_date
FROM contract_payments p;

CREATE VIEW IF NOT EXISTS supplier_balances AS
SELECT s.*,
  COALESCE((SELECT SUM(c.amount) FROM contracts c WHERE c.supplier_id=s.id AND c.type='procurement'),0) AS purchase_total,
  COALESCE((SELECT SUM(CASE WHEN t.type='expense' THEN t.amount ELSE -t.amount END)
    FROM transactions t LEFT JOIN contracts c ON c.id=t.contract_id
    WHERE COALESCE(t.supplier_id,c.supplier_id)=s.id),0) AS paid_total,
  COALESCE((SELECT SUM(c.amount) FROM contracts c WHERE c.supplier_id=s.id AND c.type='procurement'),0) -
  COALESCE((SELECT SUM(CASE WHEN t.type='expense' THEN t.amount ELSE -t.amount END)
    FROM transactions t LEFT JOIN contracts c ON c.id=t.contract_id
    WHERE COALESCE(t.supplier_id,c.supplier_id)=s.id),0) AS payable_balance
FROM suppliers s;

-- The application raises user_version only when needed, preserving newer schema versions.
