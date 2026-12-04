-- Short-lived, one-time codes for Telegram news opt-in on Smart Zaki.
CREATE TABLE IF NOT EXISTS news_telegram_codes (
  nonce TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  chat_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_news_telegram_codes_expiry ON news_telegram_codes(expires_at);
