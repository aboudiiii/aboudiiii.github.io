-- Track products already seen by the Telegram news autoposter.
CREATE TABLE IF NOT EXISTS news_autopost_products (
  slug TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('baseline','pending','sending','sent')),
  first_seen_at INTEGER NOT NULL,
  posted_at INTEGER,
  telegram_message_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_news_autopost_due
  ON news_autopost_products(status, first_seen_at);
