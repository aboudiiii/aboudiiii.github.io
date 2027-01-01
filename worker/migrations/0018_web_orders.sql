-- Orders placed on the web, by buyers without Telegram. The private link token is never stored, only its hash.
CREATE TABLE IF NOT EXISTS shop_web_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference_id TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  items_json TEXT NOT NULL,
  paper_size TEXT NOT NULL DEFAULT 'A4' CHECK (paper_size IN ('A4','Letter','both')),
  total_usd_cents INTEGER NOT NULL,
  total_iqd INTEGER NOT NULL CHECK (total_iqd > 0),
  email TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid')),
  downloads INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  paid_at INTEGER,
  checked_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_shop_web_orders_open ON shop_web_orders(status, checked_at);
