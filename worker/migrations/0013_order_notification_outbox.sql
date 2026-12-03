-- Reliable admin-channel notification for every new order (transactional outbox).
-- The row is inserted in the SAME D1 batch that creates the order, so a Worker stop right after the order exists cannot lose the notice.
-- Exactly one notification per order (UNIQUE order_id). Sending claims the row atomically with a short lease.
-- Telegram has NO exactly-once guarantee: a crash between "Telegram accepted" and "result saved", or a timeout / dropped connection
-- after Telegram accepted the message, can produce ONE duplicate notice on retry. This is at-least-once delivery, not exactly-once.
CREATE TABLE shop_order_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL UNIQUE REFERENCES shop_orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sending','sent','failed','skipped')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_attempt_at INTEGER,
  next_attempt_at INTEGER NOT NULL,
  lease_token TEXT,
  lease_expires_at INTEGER,
  telegram_message_id TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER,
  CHECK (status <> 'sent' OR telegram_message_id IS NOT NULL),
  CHECK (status <> 'sending' OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL))
);
-- Recovery scan: rows that are due (pending/failed) or whose lease has expired.
CREATE INDEX idx_shop_order_notifications_due ON shop_order_notifications(status, next_attempt_at);
CREATE INDEX idx_shop_order_notifications_lease ON shop_order_notifications(status, lease_expires_at);
