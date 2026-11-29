-- Additive and re-runnable: indexes that support the daily retention cleanup. No table or column changes.
CREATE INDEX IF NOT EXISTS idx_shop_webhook_updates_time ON shop_webhook_updates(processed_at);
CREATE INDEX IF NOT EXISTS idx_shop_reader_logs_created ON shop_reader_access_logs(created_at);
