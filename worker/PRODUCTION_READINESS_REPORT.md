# AL-HAYALI DIGITAL LIBRARY — Production Readiness Report

Date of audit: 2026-11-29. Base: `main` @ `70a5a28abc58c53553077353f74f79788bc343da` (= `origin/main`).
Mode: read-only against Cloudflare (D1 `SELECT` only, R2 `get --pipe` only, `wrangler secret list` names only). Local code/test changes only. **Nothing was deployed, applied, uploaded, registered or published.**

## 1. Executive summary

| Area | Verdict |
|---|---|
| D1 schema & catalog | **PASS** — remote schema is identical to what migrations 0001–0011 build (27 tables, 19 indexes, no column drift); catalog rows identical to the repo. |
| R2 | **PASS** — 534/534 objects present, non-empty and correctly formatted. |
| Tests | **PASS** — 157/157 Worker tests; `check_site.py` 0 ERROR; `npm audit` 0 vulnerabilities. |
| Code defects found | 3 real defects fixed locally with regression tests (section 9–10). |
| Worker / webhook | Not deployed; legacy Termux bot untouched. Confirmed: live Worker still answers `/reader` and `/shop-tg/*` with 404 (old code). |
| **Go-live blockers** | 2 missing Worker secrets (`SHOP_OWNER_ID`, `SHOP_PAYMENT_INSTRUCTIONS`), the unmerged fixes in this report, an isolated end-to-end test on a **separate test bot**, GitHub environments/gate not yet verified, and an approved cutover window (section 11). |

Without `SHOP_OWNER_ID` the owner would receive no receipts and nobody could approve orders. **Do not cut over before that secret exists.**

## 2. Repository and environment status

- Branch `main` clean except the preserved untracked `worker/scripts/backup-diagnostic.mjs` (not staged, not modified; a copy was saved outside the repo in `E:\aboudiiii.github.io-main\backup-final-audit\`).
- Recent history: PR #70 (Phase 3.2), PR #73 (wrangler local execution), lockfile commit.
- `worker/package.json`: wrangler pinned `4.169.1` (devDependency), `pdf-lib ^1.17.1`; lockfile consistent; `npm audit` = 0 vulnerabilities.
- `wrangler.toml`: D1 `hayali`, R2 binding `SHOP_FILES` → `hayali-shop-files`, vars `SHOP_READER_URL` (= the live Worker origin) and `SHOP_BOT_USERNAME`, crons 05:00/11:00/17:00 UTC.
- Deployed Worker secrets (names only, from `wrangler secret list`): `BOT_API_KEY, RATE_SALT, SHOP_TG_TOKEN, SHOP_TG_WEBHOOK_SECRET, TG_CHANNEL, TG_OWNER_ID, TG_TOKEN, TG_WEBHOOK_SECRET`.
  **Missing:** `SHOP_OWNER_ID`, `SHOP_PAYMENT_INSTRUCTIONS` (required for the shop); `BREVO_API_KEY`, `MAIL_FROM` (optional: email login codes only).
  Value quality (e.g. `SHOP_TG_WEBHOOK_SECRET` ≥16 chars of `[A-Za-z0-9_-]`) cannot be read back and must be verified by the owner or by the test-bot dry run.
- Workflows: all production workflows (deploy, migrate, secrets, clear-feedback) require the `PRODUCTION_GATE` environment secret and `main`. Whether the four GitHub Environments exist with required reviewers could not be verified without GitHub admin access — documented blocker.

## 3. D1 audit results (SELECT only)

- `d1_migrations`: 0001 … 0011 all present; none pending.
- Tables: all 15 `shop_*` tables (countries, coupons, delivery_attempts, delivery_locks, meta, order_items, orders, products, rate_limits, reader_access_logs, reader_sessions, samples, support_links, users, webhook_updates) + 11 legacy tables. No missing/extra tables, no column differences (name/type/notnull/pk compared for every table), no missing/extra indexes (incl. delivery-lock expiry, reader session expiry, housekeeping indexes of 0011).
- `shop_orders` contains `coupon_release_state`, `legacy_order_code`; `shop_delivery_locks` has `lock_token, expires_at`.
- `shop_products`: 16 rows, identical to the repo (key, titles, price, files, content type, page counts). Six reader products: `j`=62, `n`=124, `r`=109, `v`=47, `x`=93, `y`=53 → **488 pages**.
- `shop_countries`: 7 rows, identical to the repo.
- Legacy data intact (counts): orders 2, order_items 2, feedback 4, subscribers 2, coupons 0, sessions 7, login_codes 3, analytics_events 15, announcements 1, rate 7, admin_audit 0.
- All shop runtime tables are empty (0 users/orders/sessions/logs/webhook updates) — consistent with "shop never ran in production".
- Site ↔ D1 prices: the 16 product prices in `assets/app.js` equal `shop_products.price_usd_cents/100` exactly.

## 4. R2 verification results

`node scripts/verify-r2-assets.mjs --concurrency 8` (read-only): total 534, ok 534, bad 0. Covers 16/16, product files 26/26, samples 4/4, reader pages 488/488 (per book n124 r109 j62 y53 v47 x93). Total 54,394,890 bytes. The previously empty `reader-pages/x/57.webp` is now valid.

## 5. ShopBot functional audit

Traced (code + the real-SQLite test harness): catalog → product → cart → checkout (A4/Letter/both) → country multiplier (server side) → coupon (reserve atomically, release once) → payment instructions → pending order → receipt photo → review → owner approve/reject (owner id only) → delivery (per-file attempt records, lease lock, 5-attempt cap, retry) → protected-reader link → mirror to legacy `orders` (`shop-<id>`). Webhook: path secret + header secret (constant-time), update de-duplication, per-user flood limit, blocked users.
Results: flows behave as designed; tests cover each stage including concurrency of approvals. Defect found and fixed: **double-tap created duplicate orders** (section 9).
Not testable offline: real Telegram delivery, real R2 latency, Mini App inside the Telegram client — covered by the test-bot stage (section 12).

## 6. Protected reader security audit

Good: Telegram `initData` HMAC verified (`WebAppData` key) with 5-min freshness; identity from signed data only; sessions need an approved order owned by that user (or review/delivery_failed only if the reader link was already delivered); token = 2 UUIDs, stored only as SHA-256; 15-min expiry; session creation limited to 10/10 min per user; page fetch limited to 60/min and 3× page-count per session; `Cache-Control: no-store`, `nosniff`, no referrer; zero-byte/missing pages never served; page access logged.
Weaknesses (documented, not fixable in code): the watermark label is a visual deterrent only — screenshots and screen recording cannot be technically prevented; a legitimate buyer can still photograph pages. `purgeShopData` cron trims logs/sessions. No CSP report endpoint. These are accepted residual risks for a reading-only product.

## 7. Website and UX audit

Live site: 11 key URLs return HTTP 200. Source checks: 50 `<img>` all with `alt`; `lang`/viewport present on content pages; reduced-motion kill-switch present; sitemap lists all 25 public pages; `check_site.py` reports 0 ERROR (404.html/admin.html metadata notes are intentional, noindex/non-public). Prices verified against D1. **Not performed:** visual/mobile pass in a real browser, Lighthouse/performance measurement, coloring-demo and playground interaction tests — recommended before launch (no site change is published by this report).

## 8. Test results (executed)

| Check | Result |
|---|---|
| `cd worker && npm test` | **157 tests, 157 pass, 0 fail** (was 153 before this audit; +4 regression tests) |
| `node --check worker/src/*.js worker/scripts/**/*.mjs` | all OK |
| `python scripts/check_site.py` | **0 ERROR** (after the Windows path fix below) |
| `npm audit` | 0 vulnerabilities |
| `git diff --check` | clean |
| R2 verify | 534/534 |
| D1 schema/data comparison | 0 differences |

## 9. Issues discovered

1. **Duplicate orders on double tap (real defect, customer-facing).** Reproduced: 3 concurrent size taps → 3 orders and, with a coupon, 3 coupon uses. Cause: cart read, order insert and cart clear were not atomic.
2. **Owner report failure stopped everything else in the cron.** `sendScheduledReports` throws when Telegram fails; it was awaited before the channel post, analytics purge and (at 05:00) shop purge/expiry/mirror sync, so one Telegram outage skipped all of them.
3. **`scripts/check_site.py` false errors on Windows** (backslash paths vs sitemap URLs): 21 bogus "NOT IN SITEMAP" errors.
4. JSON API responses lacked `X-Content-Type-Options: nosniff` (hardening).
5. Missing secrets `SHOP_OWNER_ID`, `SHOP_PAYMENT_INSTRUCTIONS` (blocker, owner action).
6. GitHub Environments/reviewers unverified (blocker, owner action).
7. No end-to-end run against a separate test bot yet (blocker for cutover).
8. `SHOP_TG_TOKEN` is the real SmartZaki_Bot token: registering the shop webhook switches the bot from polling to webhook — Termux polling then stops receiving updates (by Telegram design). Cutover must be a planned window.
9. Residual: reader watermark deterrent only; `deploy-worker.yml`, `worker-secrets.yml`, `clear-feedback.yml` still call `npx wrangler@4` on Linux runners (acceptable).

## 10. Fixes performed (local only, uncommitted)

| File | Fix | Regression test |
|---|---|---|
| `worker/src/shopbot.js` | `createOrder` claims the cart with an atomic conditional `UPDATE … WHERE selected_items=<read value>`; only the winner continues; the cart is restored if coupon reservation or order creation fails | `regression: double-tapping the size button creates exactly one order and reserves the coupon once`; `regression: a failed order creation gives the cart back so the customer can retry` (test failed 1≠3 before the fix) |
| `worker/src/index.js` | Each cron job (`reports`, `autopost`, analytics purge) isolated with `.catch` + log (`cron_reports_failed`, …) | `regression: a failing owner report … must not stop channel posting or the shop housekeeping` (failed before the fix) |
| `worker/src/util.js` | `json()` adds `X-Content-Type-Options: nosniff` | `regression: JSON API responses carry X-Content-Type-Options: nosniff` |
| `scripts/check_site.py` | normalise page paths to `/` | verified by running the script |

New files: this report. Existing tests were not weakened or removed.

## 11. Remaining blockers

1. Merge the local fixes (PR) and re-run CI (`Test Cloudflare Worker`, `check-site`).
2. Owner creates secrets `SHOP_OWNER_ID` (numeric Telegram id) and `SHOP_PAYMENT_INSTRUCTIONS` (real payment text) — never in Git/chat.
3. Verify `SHOP_TG_WEBHOOK_SECRET` is ≥16 chars `[A-Za-z0-9_-]` (re-`put` a fresh one via the secrets workflow if unsure — requires approval).
4. Create the four GitHub Environments with required reviewers + `PRODUCTION_GATE` (README "بوابة الإنتاج").
5. Run a full test on a **separate test bot + isolated test Worker/D1/R2** (or a test D1 snapshot) before touching SmartZaki_Bot.
6. Visual/mobile/Lighthouse pass of the website.
7. Explicit written approval of the cutover window.

## 12. Production deployment checklist (nothing here has been run)

- [ ] Fixes merged; `main` green; backup taken: `node scripts/d1-backup.mjs --out "E:\backups\hayali"` (local only), note the Time Travel bookmark.
- [ ] R2 re-verified: `node scripts/verify-r2-assets.mjs --concurrency 8` → 534/534.
- [ ] Secrets set (item 11.2–11.3).
- [ ] GitHub gate configured; workflows run only from `main`.
- [ ] Test-bot end-to-end passed: browse → cart → order → receipt → approve → file → reader link → open reader in Telegram → reject path → coupon release → cancel.
- [ ] `deploy-worker.yml` run with confirm `DEPLOY` (it requires "No migrations to apply", runs tests and `--dry-run` first).
- [ ] Post-deploy smoke (read-only): `/api/stats` 200, `/reader` 200, `/shop-tg/x` POST → 403/404, site pages 200.

## 13. Telegram cutover checklist (separately approved window)

1. Announce a short maintenance window. Keep Termux running until step 4.
2. Confirm the Worker is deployed and smoke-tested; confirm `SHOP_OWNER_ID` receives a test message.
3. Open `https://<worker>/setup-shop/<SHOP_TG_WEBHOOK_SECRET>` once (registers webhook + secret token).
4. Stop the Termux polling bot (Telegram will not deliver `getUpdates` while a webhook is set).
5. Send `/start` from a test account; place a 1-product order; approve it as owner; confirm delivery + reader.
6. After the first real approval verify the mirrored rows: `orders`/`order_items` for code `shop-<id>` (read-only SELECT).
7. Monitor `wrangler tail` for errors for the first hour.

## 14. Rollback and recovery plan

- **Bot:** call Telegram `deleteWebhook` for the shop token (via the Bot API from the owner's machine), then restart the Termux polling bot. Customers resume on the old bot immediately; pending shop orders remain in D1.
- **Worker code:** `npx wrangler rollback` to the previous version (or redeploy the previous commit through the gated workflow).
- **D1:** migrations are additive; rollback of code does not require schema rollback. Data restore only if corrupted: `npx wrangler d1 time-travel restore hayali --bookmark <bookmark taken before the stage>` (owner approval; creates a new restore point).
- **R2:** objects are read-only in this plan; re-upload only through `scripts/upload_shop_assets.py` with approval.
- **Secrets:** Cloudflare secrets cannot be read back; keep an owner-held record outside Git; never rotate during cutover.

## 15. Exact commands for the next approved stage

Run from `worker/` after the fixes are merged and approval is given.

```
# 1. local backup (read-only on Cloudflare)
node scripts/d1-backup.mjs --out "E:\backups\hayali"
# 2. R2 check (read-only)
node scripts/verify-r2-assets.mjs --concurrency 8
# 3. migrations status (read-only) - must print "No migrations to apply"
node node_modules/wrangler/bin/wrangler.js d1 migrations list hayali --remote
# 4. secrets (values typed at the hidden prompt, never in chat/Git)
node node_modules/wrangler/bin/wrangler.js secret put SHOP_OWNER_ID
node node_modules/wrangler/bin/wrangler.js secret put SHOP_PAYMENT_INSTRUCTIONS
# 5. tests then deploy (preferred: GitHub Actions "Deploy Worker", confirm DEPLOY)
npm test
node node_modules/wrangler/bin/wrangler.js deploy --dry-run --outdir "$env:TEMP\worker-build"
node node_modules/wrangler/bin/wrangler.js deploy
# 6. webhook registration: only in the approved cutover window (step 13.3)
```

## Addendum — independent review of the local changes (supersedes counts above)

Additional defects found and fixed during review: (a) `scripts/update_sitemap.py` produced a wrong sitemap on Windows (backslash URLs, lost ordering) — same cause as `check_site.py`; fixed and verified on a throw-away copy (urls, order and priorities identical to the committed sitemap); (b) cron error logs could contain a bot token if a fetch error embedded the URL — new `errText()` redacts it (test failed before the fix); (c) `html()` responses lacked `nosniff`.
Tests now: **163 / 163 pass** (`cd worker && npm test`), 0 skipped; no existing test line was removed or changed (test diff: 0 deleted lines). New tests were mutation-checked: removing the cart claim, the coupon-path restore, the catch-path restore, or `nosniff` each makes at least one new test fail.
Residual risks of the order-creation fix: a worker crash between the cart claim and the order insert leaves an empty cart with no order (customer re-adds items; no coupon is consumed because the coupon is reserved after the claim — but a crash after the reservation and before the order insert would leak one coupon use); if the confirmation message fails after the order is saved the customer may not see the order number (it appears in "my orders"); both are pre-existing classes of risk, not regressions.

## Addendum 2 — checkout crash-consistency (supersedes the earlier "residual risk" paragraph)

The earlier fix (cart claim, then coupon use, then order insert, then rollback) still had crash windows: a crash after the claim emptied the cart with no order, and a crash after the coupon reservation consumed a use with no order. It is **replaced** by a fully atomic design: `createOrder` now writes order + order items + coupon use + cart clearing in **one D1 `batch()`** (a single transaction). The order insert is guarded on "cart unchanged" and "coupon still usable"; every later statement is guarded on the order row existing; the order id is allocated from `sqlite_sequence`/`MAX(id)` and a rare id collision rolls the whole batch back and retries with a fresh id (max 3). There is no intermediate state, hence nothing to recover. Compensating deletes/restores were removed. Notifications after the commit can never turn a committed order into an error.
Verified: crash simulated after 0,1,2,3 and 4 statements of the batch (state pristine, retry creates exactly one order and one coupon use); crash after commit; id race; 5 simultaneous taps; last-coupon race; recovery (`expireStaleOrders`) releases the coupon of a real stale order exactly once, never for rolled-back attempts, never for review/approved orders. Mutation checks: removing the cart guard, the coupon guard, the order-existence guard on the coupon update, or the post-commit `try` each make tests fail. Read-only check on production D1 confirmed the order-id query is valid there. Limits: the real D1 batch could not be executed against production (write); it relies on D1's documented batch-as-transaction behaviour and must be exercised once on the test-bot stage. Full suite: 169/169.

## Addendum 3 - status after the staging preparation (2026-11-29)

- Local commits (not pushed): `3a73294` checkout/cron/headers hardening, `dd3a6d7` staging tooling, `446aeb7` separate-account decision. Worker suite: 190/190 pass.
- Lost "new order" owner notification: not a blocker - the customer's receipt triggers its own owner notification and the owner can use `/pending` and `/receipt`.
- Still blocking go-live: staging account/token (owner action), staging resources and test-bot run (`STAGING_TEST_PLAN.md`), production secrets `SHOP_OWNER_ID` and `SHOP_PAYMENT_INSTRUCTIONS`, GitHub environments, approved cutover window.
