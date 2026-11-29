// Mirrors APPROVED ShopBot orders (shop_orders) into the original website tables (orders + order_items) so that
// the customer account page (/api/me), "most ordered" (/api/stats), the admin dashboard and the owner reports see them.
//
// - Nothing in the old tables changes shape: rows are plain `orders` / `order_items` rows with code 'shop-<id>'.
// - Idempotent: the primary key (code) plus INSERT OR IGNORE means repeated calls never duplicate an order.
// - Items are written ONLY for an orders row that is provably this order's mirror (same Telegram id, no email, same
//   created_at and paid_at as the shop order), so a pre-existing legacy order with the same code never receives items.
//   This identity check does not depend on changes()/session state, so it behaves the same on D1 and in tests.
// - Only status='approved' orders are mirrored; pending/rejected/cancelled never appear on the website.
// - total_usd is what the customer actually paid (after coupon and country multiplier), in dollars.
// - Orders reported by the legacy store bot through POST /api/orders keep their own codes and are not touched.
export const shopOrderCode = (id) => 'shop-' + Number(id);

export async function mirrorShopOrder(env, orderId) {
  if (!Number.isSafeInteger(orderId) || orderId < 1) throw new Error('invalid_order_id');
  const code = shopOrderCode(orderId);
  const res = await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO orders (code, email, telegram_id, total_usd, paid_at, created_at)
      SELECT ?, NULL, telegram_id, total_usd_cents / 100.0, COALESCE(approved_at, updated_at), created_at
      FROM shop_orders WHERE id = ? AND status = 'approved'`).bind(code, orderId),
    env.DB.prepare(`INSERT OR IGNORE INTO order_items (code, product)
      SELECT ?, soi.product_key FROM shop_order_items soi
      JOIN shop_orders so ON so.id = soi.order_id
      JOIN orders o ON o.code = ?
      WHERE soi.order_id = ? AND so.status = 'approved'
        AND o.telegram_id = so.telegram_id AND o.email IS NULL
        AND o.created_at = so.created_at AND o.paid_at = COALESCE(so.approved_at, so.updated_at)`).bind(code, code, orderId),
  ]);
  return Number(res?.[0]?.meta?.changes || 0) > 0; // true only when a new website order row was created
}

// Self-healing backfill (daily cron): mirrors approved orders that are not on the website yet.
// One failing order never blocks the others: it is logged and retried on the next run.
export async function syncShopOrders(env, limit = 100) {
  const todo = await env.DB.prepare(`SELECT so.id FROM shop_orders so
    WHERE so.status = 'approved' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.code = 'shop-' || so.id)
    ORDER BY so.id LIMIT ?`).bind(limit).all();
  let n = 0;
  for (const r of todo.results || []) {
    try { if (await mirrorShopOrder(env, r.id)) n++; }
    catch (e) { console.error('shop_sync_order_failed', r.id, String(e?.message || '').slice(0, 120)); }
  }
  return n;
}
