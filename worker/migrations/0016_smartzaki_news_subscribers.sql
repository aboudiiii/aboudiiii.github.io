-- Smart Zaki news audience is separate from legacy subscribers created by the old news bot.
CREATE TABLE IF NOT EXISTS smartzaki_news_subscribers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_smartzaki_news_subscribers_id ON smartzaki_news_subscribers(id);
