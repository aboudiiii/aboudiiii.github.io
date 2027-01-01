-- One Wayl payment link per shop order. state: open -> done | failed (delivery, owner retries) | orphan (paid after cancel).
CREATE TABLE IF NOT EXISTS shop_wayl_links (
  order_id INTEGER PRIMARY KEY REFERENCES shop_orders(id) ON DELETE CASCADE,
  reference_id TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  total_iqd INTEGER NOT NULL CHECK (total_iqd > 0),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','done','failed','orphan')),
  created_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_shop_wayl_links_open ON shop_wayl_links(state, checked_at);
