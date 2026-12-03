# ShopBot on Cloudflare Workers: implementation and rollout

Status: the Worker code (ShopBot, protected reader, website integration) is merged and covered by tests. **The production rollout has not happened yet**: D1 migrations `0004` to `0011` (migration `0012` is a new local candidate and has not been applied), the Worker deployment and the Telegram webhook are applied step by step, each after explicit approval (see "Rollout plan"). Until the final cutover the legacy Termux bot keeps serving customers.

## Architecture

- One Worker (`hayali-reviews`): `src/shopbot.js` (webhook, catalog, cart, orders, receipts, approval, delivery), `src/reader.js` (protected reader), `src/shoplink.js` (website integration), plus the existing website modules, which are not replaced.
- D1 `hayali`: only new `shop_*` tables (15 after migration `0011`). The website tables (`orders`, `order_items`, `sessions`, ...) keep their shape.
- R2 `hayali-shop-files` (binding `SHOP_FILES`): private. Product files, covers, free samples and one WebP per reader page. No public access, no `r2.dev`, no custom domain. No route accepts a client-supplied object key.
- Telegram: a dedicated ShopBot token (`SHOP_TG_TOKEN`), distinct from the announcements bot (`TG_TOKEN`). Webhook at `/shop-tg/<SHOP_TG_WEBHOOK_SECRET>` and Telegram's `X-Telegram-Bot-Api-Secret-Token` header, both checked in constant time.
- No long polling, local SQLite, local disk, Termux process or qpdf. PDFs are stamped in the Worker with `pdf-lib`.

## Configuration

| Name | Kind | Where |
|---|---|---|
| `SHOP_TG_TOKEN` | secret | locally: `npx wrangler secret put` |
| `SHOP_TG_WEBHOOK_SECRET` | secret, 16 to 256 chars of `A-Za-z0-9_-` (otherwise the Worker answers 503) | locally |
| `SHOP_OWNER_ID` | secret, numeric Telegram id of the owner (the owner must have sent `/start` to the bot) | locally or `worker-secrets.yml` |
| `SHOP_PAYMENT_INSTRUCTIONS` | secret (may contain account details) | locally or `worker-secrets.yml` |
| `SHOP_READER_URL` | public var in `wrangler.toml`: https origin of the Worker, no path, no trailing slash | `wrangler.toml` |
| `SHOP_BOT_USERNAME` | public var in `wrangler.toml` | `wrangler.toml` |
| `SHOP_FILES` | R2 binding | `wrangler.toml` |

Never put tokens, keys, passwords or database backups in Git, in GitHub Actions artifacts or in chat. The repository is public.

## Behaviour that matters

- Catalog and checkout: 16 products, country price multipliers from `shop_countries`, totals and coupon discounts computed on the server, A4/Letter/both file choice.
- Coupons: reserved atomically before the order is created, rolled back if order creation fails, released exactly once when an order is cancelled, rejected or expires (`coupon_release_state`).
- Orders: `pending` -> `review` (receipt photo) -> `approved` or `rejected`/`cancelled`; `delivery_failed` is retryable (5 attempts per file). Pending orders without a receipt are cancelled after 48 hours by the 05:00 UTC cron.
- Receipts: the receipt is stored before the owner is notified; if the notification fails nothing is lost and the owner can resend it with `/receipt <id>`.
- Owner commands: `/help`, `/pending`, `/stats`, `/coupon CODE PERCENT MAX`, `/receipt ID`. Every admin action checks the sender id.
- Abuse protection: 30 updates per minute per user (owner exempt), `shop_users.blocked` honoured, duplicate update ids ignored.
- Reader books (`n`, `r`, `y`, `j`, `v`, `x`; 124/109/53/62/47/93 pages): delivered as a Mini App link, never as the PDF. The purchase entitlement is permanent while the order remains approved; each browser session lasts 15 minutes and can be renewed through signed Telegram initData. Only a token hash is stored, 10 sessions per 10 minutes, 60 pages per minute, and a view budget of 3x the page count per session. Missing or zero-byte pages are never served and no link is sent for a book whose first or last page is missing or empty. The watermark is a CSS overlay built from Telegram-signed data; it is not baked into the page image.

## Website cart handoff (`src/shopcart.js`)

- The website POSTs product keys and size to `/api/shop/cart/session`; the Worker validates every key against active D1 products and ignores client prices.
- The Worker stores only a SHA-256 token hash. The 192-bit random token expires after 30 minutes and fits Telegram’s 64-character start-payload limit.
- `/start cart_<token>` atomically consumes the token once, imports the items and selected size, and opens the bot cart. Expired, replayed, malformed or inactive-product sessions fail closed.
- Legacy single-product `o_<key>_<size>` channel links and `ref_<id>` referrals remain supported.
- Automatic discounts (the `i+k` pair and `m+a+f+s` bundle) are recomputed by the Worker at cart display and checkout. Coupons apply after automatic bundle discounts.
- USD/IQD display uses `shop_settings.usd_iqd_rate`; this display FX rate is separate from each country’s `price_multiplier`. The initial value remains the existing 1,500 IQD/USD estimate and can be changed in D1.

## Website integration (`src/shoplink.js`)

When an order becomes `approved` it is copied into the website tables so that the customer account page (`/api/me`), `/api/stats`, the admin dashboard and the owner reports see it:

- `orders.code = 'shop-<id>'`, `total_usd` = what the customer paid (after coupon and country multiplier), `paid_at` = approval time, `email` = NULL; one `order_items` row per product.
- `INSERT OR IGNORE` on the primary key: never duplicated, never overwrites a legacy row with the same code.
- Only `approved` orders are copied. A failed copy never fails the delivery; the daily 05:00 UTC cron repairs it (`syncShopOrders`).
- Telegram-login accounts see their purchases (`orders.telegram_id`); email-login accounts do not, because shop orders carry no email.
- Orders reported by the legacy bot through `POST /api/orders` are unchanged.

## Operations tooling (all local or approval-gated)

- `worker/scripts/d1-backup.mjs --out <folder outside the repository>`: export + verify (SQLite import, `integrity_check`, row counts against the live database with SELECT only) + Time Travel bookmark + manifest. Refuses any git work tree. The backup contains customer data and is never uploaded.
- `worker/scripts/d1-migrate-one.mjs`: applies exactly one migration. Dry run unless `--execute`. Requires the next-pending file, its sha256 (CRLF-normalised), `APPLY <file>` and a bookmark. The `d1-migrate.yml` workflow runs the same script behind a GitHub Environment with required reviewers.
- `worker/scripts/verify-r2-assets.mjs`: read-only check of the 534 expected R2 objects (26 product files, 16 covers, 4 samples, 488 reader pages): missing, empty or wrong-format objects are reported.
- `deploy-worker.yml`: tests, refuses to deploy while migrations are pending, dry run, deploy. `worker-secrets.yml`: four allow-listed secrets only. Bot tokens and webhook secrets are set locally.

## Migrations: final safe order

All migrations are additive: they create `shop_*` tables, add columns to those new tables, seed the catalog or add indexes. The website tables are untouched. Apply one at a time, never with a bulk `migrations apply` on production. Take a fresh local backup and Time Travel bookmark first (`d1-backup.mjs`).

| Step | File | sha256 (LF) | After applying (shop tables / products / countries / readers) |
|---|---|---|---|
| 0 | `0001` to `0003` | already applied | 0 / - / - / - |
| 1 | `0004_shopbot.sql` | `7af2913b62535931dc1f4cc872a6066d573a5f742437328f83e200ad77f4cde2` | 11 / 0 / - / - |
| 2 | `0005_shopbot_catalog.sql` | `094252d3057b3a722e76a7168135653b35e1099472f507c531b57bae69b5904d` | 11 / 16 / - / - |
| 3 | `0006_shopbot_delivery_lock.sql` | `478e061a57e2aa186718aed905dedd124c21df47e705d7e18912288cb54159db` | 12 / 16 / - / - |
| 4 | `0007_shopbot_country_pricing.sql` | `ec9e87f28aed19e41ad9a626dee7541f6f410f719996a9bd4f32d0432337a7ff` | 13 / 16 / 7 / - |
| 5 | `0008_shopbot_coupon_release.sql` | `3bd78cf75d812e179e90ce3e91cc01bc2a033720e2d24ba0f6935e415da35dca` | 13 / 16 / 7 / - |
| 6 | `0009_shopbot_protected_reader.sql` | `fa82fb6eaba17aa558baf47920f3e0fb75d35d66fee88a5966336504fa572d9d` | 15 / 16 / 7 / 0 |
| 7 | `0010_reader_catalog.sql` | `aafb1fa3a5e2aa66e280708ba289d69d81ae19de4fa260af11b22bf52eeb18a8` | 15 / 16 / 7 / 6 |
| 8 | `0011_shop_housekeeping_indexes.sql` | `23d33c7bf9e77939688e5979958f7b544d69d5cc9f3aad716761d3d00d028f33` | 15 / 16 / 7 / 6 |
| 9 | `0012_shared_cart_and_currency.sql` | `0813407c986debf909d53d650f129a5b8cd5df63680bfc2cf42b7b87462d95f2` | 17 / 16 / 7 / 6 |

Notes: compute the hash yourself (`d1-migrate-one.mjs` prints it in its dry run) and compare it with the reviewed value before executing. Step 7 (`0010`) is **enforced**, not just documented: `d1-migrate-one.mjs` runs the read-only R2 check itself (also in a dry run) and refuses the migration unless all 534 objects, including every reader page, are present and non-empty, because `0010` switches six products from file delivery to the reader. The known empty page `reader-pages/x/57.webp` therefore blocks `0010` until it is re-uploaded. The old Worker never touches `shop_*`, so applying steps 1 to 8 before the new deployment is safe for the live site. Rollback of a step is a D1 Time Travel restore to the recorded bookmark, which overwrites current data and needs explicit approval.

## Rollout plan (each step needs explicit approval)

1. Local backup + bookmark (`d1-backup.mjs`).
2. Optional but recommended: an isolated test environment (separate Worker, D1 and R2 bucket, no cron, a throw-away test bot) and a full run of the scenarios below.
3. Migrations one at a time (table above), verifying counts after each.
4. R2 completeness (`verify-r2-assets.mjs`) before `0010`.
5. Secrets (`SHOP_OWNER_ID`, `SHOP_PAYMENT_INSTRUCTIONS`) and a webhook secret of 16+ chars; the public vars are already in `wrangler.toml`.
6. `wrangler deploy --dry-run`, then `deploy-worker.yml`. Rollback: `wrangler rollback <previous version id>`.
7. Test bot: order, receipt, approve, reject, coupon, cancel, `/receipt`, samples, support relay, reader (second account refused, session expiry and renewal), flood limit.
8. Reader inside Telegram on a real phone (CSP and Mini App behaviour).
9. Verify website cart handoff, one-time token redemption, central FX setting and automatic bundle discounts on staging before any production migration or deployment.
9. cutover to the real bot: set the real `SHOP_TG_TOKEN`, register the webhook once with `/setup-shop/<secret>`, stop the Termux polling at that moment. Rollback: `deleteWebhook` for the shop bot and restart Termux (Telegram keeps pending updates for 24 hours). Orders created through the Worker in the meantime stay in D1 and are unknown to the legacy bot.

## Known gaps

- **Data issue found by `verify-r2-assets.mjs`:** `reader-pages/x/57.webp` (page 57 of the C++ book) is a zero-byte object in R2. It must be re-uploaded from the source render before `0010` is applied. Until then the reader answers "page not ready" for that page (never logged as a view) and shows a clear message.

- Only the main menu is translated to English; the rest of the bot is Arabic.
- Receipts are accepted as photos only (not PDFs or image documents).
- No re-delivery feature after the first successful delivery; no referral rewards (links are tracked only).
- The reader watermark is an overlay, not baked into the image; pages can be captured within the rate limits.
- Workers CPU and memory limits for stamping very large PDFs are not measured; the free plan may be too small.
