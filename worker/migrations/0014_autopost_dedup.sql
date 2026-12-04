-- Persistent deduplication for scheduled product posts.
-- The first successful scan seeds the existing catalogue as baseline; only later slugs are eligible.
CREATE TABLE IF NOT EXISTS autopost_products (
  slug TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('baseline','pending','sending','sent')),
  lease_token TEXT,
  lease_until INTEGER,
  telegram_message_id TEXT,
  created_at INTEGER NOT NULL,
  posted_at INTEGER,
  CHECK (status <> 'sending' OR (lease_token IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK (status <> 'sent' OR posted_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_autopost_products_pending ON autopost_products(status, created_at, slug);
