# Staging end-to-end test plan

Rules: use only the test bot, test accounts and `STG-*` coupons. No real payment is ever made (`SHOP_PAYMENT_INSTRUCTIONS` says "TEST ONLY"). Owner = the test owner account. Record the observed result in the last column; **an empty cell means not executed**.

Legend for "Local automated evidence": the scenario is exercised against a real SQLite database + fake R2/Telegram in `npm test` (latest recorded run: 205 passed, 0 failed, 1 skipped). That proves the logic, **not** the live Telegram/Cloudflare behaviour — the staging run still has to confirm it.

Seed accounts (fake ids ≥ 9000000000) exist only for deterministic coupon/block cases; your real test accounts are created on `/start`.

## Mandatory live-test safety gates (complete before sending any receipt)

- [ ] Confirm `SHOP_TG_TOKEN` belongs to the dedicated `@HayaliStagingBot` test bot (verify using `getMe`); never use `@SmartZaki_Bot`.
- [ ] Confirm `SHOP_OWNER_ID` is the separate staging test-owner account, not a production owner account.
- [ ] Confirm `SHOP_PAYMENT_INSTRUCTIONS` visibly says **TEST ONLY — DO NOT PAY**. Do not make a real payment.
- [ ] Confirm `SHOP_RECEIPTS_CHANNEL_ID` points to a private, staging-only Telegram channel/group. It must not be the production receipts channel. Do not send receipt photos until this is confirmed.
- [ ] Confirm `getWebhookInfo` for the staging bot points exactly to `https://hayali-reviews-staging.iraqivip.workers.dev/shop-tg/<staging-secret>`; do not inspect or change the production bot webhook.
- [ ] The local website preview must point to the staging Worker and every shop/review bot link must point to `@HayaliStagingBot`. Never test through the public production site.

If any gate is unknown, stop before checkout/receipt submission. Catalog browsing and non-mutating checks may continue only against the staging bot.

## A. Catalog
| ID | Steps | Expected | Local automated evidence | Staging result |
|---|---|---|---|---|
| A1 | `/start`, open each section | all 16 products listed with title/price per migrations | `shopbot.test` catalog/migrations | NOT EXECUTED |
| A2 | open a product | description, price in USD cents formatted, cover shown | shopbot tests | NOT EXECUTED |
| A3 | open a missing key via crafted callback `s:p:zzz` | polite "not available", no error | shopbot invalid callback paths | NOT EXECUTED |
| A4 | send malformed callback data (`s:`, `s:toggle:` + 200 chars) | ignored, HTTP 200, nothing written | webhook tests | NOT EXECUTED |
| A5 | change country, check multiplier | price × multiplier server-side | `country pricing multiplier` | NOT EXECUTED |

## B. Cart
| ID | Steps | Expected | Local | Staging |
|---|---|---|---|---|
| B1 | add item, view cart | listed once | order flow | NOT EXECUTED |
| B2 | remove item / clear cart | empty cart message | order flow | NOT EXECUTED |
| B3 | tap "add" 5× quickly | one entry (toggle semantics), no error | repeated updates | NOT EXECUTED |
| B4 | two phones/accounts add at once | independent carts | concurrency tests | NOT EXECUTED |
| B5 | >20 items / duplicate ids via crafted state | rejected cart | createOrder validation | NOT EXECUTED |

## C. Checkout and atomic order creation
| ID | Steps | Expected | Local | Staging |
|---|---|---|---|---|
| C1 | cart → checkout → size A4 | order #n pending, owner notified, cart empty | `order flow` | NOT EXECUTED |
| C2 | tap size button 5× | exactly one order | `double-tapping…`, `5 simultaneous taps` | NOT EXECUTED |
| C3 | invalid size / empty cart / inactive product | no order | `invalid size…` | NOT EXECUTED |
| C4 | read D1 (`wrangler d1 execute DB --env staging --remote --command "SELECT …"`): order + items + coupon use + cart state | all consistent | `crash at EVERY statement boundary`, `whole batch is the unit of work` | NOT EXECUTED |
| C5 | failure injection: temporarily make D1 reject (e.g. not possible live) — covered offline only | no half-created state | crash tests k=0..4 | NOT APPLICABLE LIVE |
| C6 | kill the confirmation message (bot blocked by user mid-flow) | order stays complete, no duplicate | `crash AFTER commit` | NOT EXECUTED |
| C7 | retry after interruption: tap size again | single order / "already processed" | crash tests | NOT EXECUTED |

## D. Coupons (seed: STG-VALID10, STG-LAST1, STG-FULL, STG-EXPIRED, STG-OFF)
| ID | Steps | Expected | Local | Staging |
|---|---|---|---|---|
| D1 | apply STG-VALID10, checkout | 10 % discount, use counted | `seed + real shop flow` | NOT EXECUTED |
| D2 | STG-EXPIRED / STG-OFF / STG-FULL | no discount, order still created | same | NOT EXECUTED |
| D3 | two accounts redeem STG-LAST1 at once | one coupon order, `used_count`=1 | `last coupon use` tests | NOT EXECUTED |
| D4 | cancel / reject a coupon order | use released exactly once | `released exactly once` | NOT EXECUTED |
| D5 | leave an order pending > 48 h (set `created_at` back in staging D1) and run the 05:00 housekeeping manually | cancelled, coupon released once; review/approved untouched | `stale pending orders expire…`, recovery tests | NOT EXECUTED |

## E. Orders and delivery
| ID | Steps | Expected | Local | Staging |
|---|---|---|---|---|
| E1 | send receipt photo | status `review`, photo + approve/reject buttons reach the test owner | `receipt photo…` | NOT EXECUTED |
| E2 | non-owner presses approve | refused | `only the owner can approve` | NOT EXECUTED |
| E3 | owner approves (A4 and "both") | files arrive once each, PDF carries the licence stamp, status `approved` | approval/stamp tests | NOT EXECUTED |
| E4 | approve twice quickly | delivered once | concurrency in approval test | NOT EXECUTED |
| E5 | owner rejects | customer notified, coupon released once | `owner rejection…` | NOT EXECUTED |
| E6 | customer cancels pending | `cancelled` | coupon test | NOT EXECUTED |
| E7 | delivery failure: delete one staging R2 object, approve | `delivery_failed`, owner told; re-upload object, retry → delivered once; 5-attempt cap | `delivery failure keeps…` | NOT EXECUTED |
| E8 | free samples (3 per account) | stamped, limit enforced | `free samples…` | NOT EXECUTED |
| E9 | support relay both ways | messages reach each side | `support relay` | NOT EXECUTED |
| E10 | approved shop order mirrored to legacy `orders` (`shop-<id>`) and `/api/stats` | row present once | shoplink tests | NOT EXECUTED |

## F. Protected reader
| ID | Steps | Expected | Local | Staging |
|---|---|---|---|---|
| F1 | buy a reader book (e.g. key `y`), approve, open "Read" in Telegram | reader opens, pages load, licence label visible | end-to-end reader test | NOT EXECUTED |
| F2 | call page endpoint with a random token | 403 | reader tests | NOT EXECUTED |
| F3 | wait 15 min (or edit `expires_at` in staging D1) | 404 "not found" + friendly message, session renewable only for valid purchase | expiry tests | NOT EXECUTED |
| F4 | second account opens first account's order/book | 403 `purchase_not_found` | `other users are refused` | NOT EXECUTED |
| F5 | scrape pages > 60/min or > 3×page count | 429 | rate tests | NOT EXECUTED |
| F6 | page 1 and last page; page 0 / beyond count | OK / 404 | reader tests | NOT EXECUTED |
| F7 | watermark | label from signed initData (`@username` or `ID …`) shown over every page | `reader-client` tests | NOT EXECUTED |
| F8 | revoke: set order `rejected` / delete session row | next page request 404 | session join tests | NOT EXECUTED |
| F9 | tampered or stale `initData` (>5 min) | 401 | `verifyInitData` tests | NOT EXECUTED |

## G. Telegram and webhook
| ID | Steps | Expected | Local | Staging |
|---|---|---|---|---|
| G1 | POST to `/shop-tg/<wrong>` and right path with wrong/missing header | 403 | `webhook rejects…` | NOT EXECUTED |
| G2 | invalid JSON / no `update_id` | 400, nothing written | same | NOT EXECUTED |
| G3 | replay the same update | processed once | `duplicate Telegram updates` | NOT EXECUTED |
| G4 | 31 messages in a minute | extra ones dropped | `flood protection` | NOT EXECUTED |
| G5 | blocked seed user | ignored | `seed + real shop flow` | NOT EXECUTED |
| G6 | Telegram API failure (revoke the test token temporarily with BotFather `/revoke`, then restore secret) | HTTP 500 for retryable updates, no state loss | `webhook` failure tests | NOT EXECUTED |
| G7 | weak/missing webhook secret | 503 "not configured" | `fails closed` | NOT EXECUTED |

## H. Isolation (must all pass before trusting any other result)
| ID | Check | Expected | Evidence so far | Staging result |
|---|---|---|---|---|
| H1 | `node scripts/staging-preflight.mjs --require-provisioned` | OK | offline preflight OK (placeholders pending) | NOT EXECUTED |
| H2 | staging runs in a SEPARATE account: `wrangler whoami` (staging token) lists only the staging account; `d1 list` there shows only `hayali-staging`; the staging D1 id ≠ production id | different accounts | `d1 list` in the production account currently shows `hayali` only | NOT EXECUTED |
| H3 | `wrangler d1 execute DB --env staging … "SELECT value FROM shop_meta WHERE key='environment'"` | `staging` (production has no such row) | seed test | NOT EXECUTED |
| H4 | staging bucket verify 534/534; production bucket object count/size unchanged (compare with the report: 534 objects, 54,394,890 bytes) | unchanged | production verify earlier | NOT EXECUTED |
| H5 | `secret list --env staging` has none of `TG_TOKEN, TG_CHANNEL, TG_OWNER_ID, TG_WEBHOOK_SECRET, BREVO_API_KEY, MAIL_FROM` | absent | n/a | NOT EXECUTED |
| H6 | staging bot username ≠ SmartZaki_Bot; `getWebhookInfo` of the test bot points to the staging URL only | true | n/a | NOT EXECUTED |
| H7 | production bot answers a normal customer message during the whole test | still polling | n/a | NOT EXECUTED |
| H8 | production Worker still returns 404 for `/reader` (old code) and production D1 `shop_orders` count unchanged (0) | unchanged | audit this session | NOT EXECUTED |
| H9 | staging has no cron: dashboard shows no triggers; no channel post appears | none | dry-run printed no schedule | NOT EXECUTED |
| H10 | local tests prove guards: bucket/db/worker/args refusals | pass | `test/staging.test.mjs` (15 tests) | executed locally: pass |
| H11 | `SHOP_RECEIPTS_CHANNEL_ID` | private staging-only channel; not the real receipts channel | configured secret name only; target NOT VERIFIED | BLOCKED — confirm before any receipt photo |
| H12 | `SHOP_PAYMENT_INSTRUCTIONS` | visibly says TEST ONLY — DO NOT PAY | secret value not inspected | NOT VERIFIED |
| H13 | `SHOP_TG_TOKEN` + `SHOP_OWNER_ID` | dedicated test bot `@HayaliStagingBot` and separate test owner | names configured; bot identity/owner mapping not yet live-verified | NOT EXECUTED |

## Execution log template
`date | tester | ID | observed result | pass/fail | notes` — keep it outside the repository if it contains account ids.
