-- One-time website-to-Telegram cart handoff. Only a SHA-256 token hash is stored.
CREATE TABLE shop_cart_sessions (
  token_hash TEXT PRIMARY KEY,
  selected_items TEXT NOT NULL,
  paper_size TEXT NOT NULL CHECK (paper_size IN ('A4','Letter','both')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  consumed_by TEXT REFERENCES shop_users(telegram_id)
);
CREATE INDEX idx_shop_cart_sessions_expiry ON shop_cart_sessions(expires_at);
ALTER TABLE shop_users ADD COLUMN web_cart_size TEXT CHECK (web_cart_size IS NULL OR web_cart_size IN ('A4','Letter','both'));

-- Display-only FX rate. Regional price_multiplier remains a separate pricing rule.
CREATE TABLE shop_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO shop_settings(setting_key,setting_value,updated_at)
VALUES ('usd_iqd_rate','1500',unixepoch()*1000);
