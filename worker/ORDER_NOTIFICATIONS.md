# Order notifications (admin channel) - design, limits and operations

Every new order creates one notice in the private receipts channel (`SHOP_RECEIPTS_CHANNEL_ID`) at once. The receipt photo arrives later as a reply to that notice, with the same order number and the same approve/reject buttons.

## How it works (migration 0013, table `shop_order_notifications`)
- The outbox row is inserted in the **same D1 batch** as the order, so an order never exists without its notice record. `order_id` is UNIQUE: one notice per order.
- States: `pending` -> `sending` (atomic claim with a 2-minute lease) -> `sent` | `failed` (retried with backoff 30 s doubling up to 1 h) | `skipped` (the order is no longer pending/review).
- The text is built when it is **sent**, from the order's current state (a late notice shows `review`, not a stale `pending`). Prices come from the database only.
- Sending is tried immediately after the order, then again by: the sweep after every shop webhook update (up to 3 due rows, run with `ctx.waitUntil` AFTER the reply so Telegram latency never delays the webhook response; awaited inline when no ExecutionContext exists), every cron run (up to 20), the moment a receipt arrives (ignores the backoff), and the owner command below.
- Every Telegram JSON call has a 15 s timeout (`TG_TIMEOUT_MS`), well below the lease.

## Delivery guarantee: at-least-once, NOT exactly-once
Telegram offers no idempotency key for `sendMessage`. A **duplicate notice is possible** in these ambiguous windows:
1. Telegram accepted the message but the timeout / dropped connection hid the answer (`telegram_*_timeout`, `telegram_*_network_error`). The row is recorded as `failed` and retried, so the channel can get the notice twice.
2. Telegram accepted it but saving `sent` to D1 failed twice. The lease expires after 2 minutes and the notice is sent once more.
3. A send that outlives its lease (not expected with the 15 s timeout) can be re-claimed by another worker.

A missing notice is judged worse than a repeated one. Do not rely on the channel for exactly-once accounting; the order table is the source of truth.
The receipt photo is retried **without** the reply fields only when Telegram rejected the reply (for example the notice was deleted), never after a timeout, so it is not duplicated that way.

## Owner command: `/retry_notice ORDER_ID`
After 12 failed attempts a notice stays `failed` and is no longer retried automatically (the error is in `last_error`). Only the owner can run `/retry_notice 123`. It checks that the order and its outbox row exist, refuses `sent`, `skipped`, `pending`, `sending` and closed orders, then atomically sets `status='pending'`, `attempts=0` and clears the lease. It sends nothing itself: the outbox delivers within the same update. Strangers' slash commands are ignored.

## Rollout order
Apply migration 0013 **before** deploying this code. Without the table, order creation fails. Orders created before 0013 have no notice (no back-fill, to avoid flooding the channel); their receipts work as before.
Diagnose: `SELECT order_id,status,attempts,last_error FROM shop_order_notifications WHERE status<>'sent'`.
