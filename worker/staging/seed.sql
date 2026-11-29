-- STAGING-ONLY deterministic fixtures. Synthetic data: no customer information, no production data.
-- Run only against the staging database:  wrangler d1 execute DB --env staging --remote --file staging/seed.sql
-- (The product catalog, countries and reader page counts come from migrations 0005/0007/0010: realistic metadata, no personal data.)
-- Idempotent: every statement is INSERT OR IGNORE.

-- Marker so tooling can recognise the staging database.
INSERT OR IGNORE INTO shop_meta(key, value) VALUES ('environment', 'staging');

-- Coupons covering every redemption case (timestamps are fixed for determinism).
INSERT OR IGNORE INTO shop_coupons(code, percent, max_uses, used_count, expires_at, active, created_at, created_by) VALUES
  ('STG-VALID10', 10, 100, 0, 0,             1, 1700000000000, 'seed'),
  ('STG-LAST1',   20,   1, 0, 0,             1, 1700000000000, 'seed'),
  ('STG-FULL',    15,   1, 1, 0,             1, 1700000000000, 'seed'),
  ('STG-EXPIRED', 25, 100, 0, 1700000000000, 1, 1700000000000, 'seed'),
  ('STG-OFF',     30, 100, 0, 0,             0, 1700000000000, 'seed');

-- Synthetic accounts in a reserved fake range. Real test accounts are created by the bot on /start.
INSERT OR IGNORE INTO shop_users(telegram_id, username, first_name, language, country, selected_items, paper_size, active_mode, coupon_code, blocked, created_at, updated_at) VALUES
  ('9000000001', 'stg_buyer_iq',  'Staging Buyer IQ',  'ar', 'IQ', '[]', 'A4', '', NULL,          0, 1700000000000, 1700000000000),
  ('9000000002', 'stg_buyer_sa',  'Staging Buyer SA',  'en', 'SA', '[]', 'A4', '', 'STG-VALID10', 0, 1700000000000, 1700000000000),
  ('9000000003', 'stg_racer',     'Staging Racer',     'ar', 'IQ', '[]', 'A4', '', 'STG-LAST1',   0, 1700000000000, 1700000000000),
  ('9000000004', 'stg_blocked',   'Staging Blocked',   'ar', 'IQ', '[]', 'A4', '', NULL,          1, 1700000000000, 1700000000000);
