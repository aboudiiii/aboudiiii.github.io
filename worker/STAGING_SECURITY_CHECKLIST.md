# Staging security checklist

Tick each box only after observing the result. "Local" = verified by files/tests in this repository; "Live" = must be verified on the real staging resources after approval.

## 0. Cloudflare account isolation (decision A: separate staging account)
- [x] Local — decision and evidence recorded in `STAGING_ARCHITECTURE.md` §4: tokens support product-level and, where available, resource-level scopes; D1 per-database scoping is not documented; R2 bucket scoping is S3-API only; creating a Worker needs product-level Admin → a narrowly scoped token in the production account cannot be proven narrow.
- [x] Local — `[env.staging] account_id` is pinned (placeholder until the account exists); preflight requires a 32-hex id, rejects an id equal to production's (`HAYALI_PRODUCTION_ACCOUNT_ID`) and rejects a staging URL under the production `workers.dev` subdomain (test-covered).
- [ ] Live — the staging account is a different account from production, with no shared membership/token.
- [ ] Live — `wrangler whoami` shows **only the staging account** before every create command (this machine's OAuth login is the production account).
- [ ] Live — the staging API token: account = staging, expiry set, permissions limited to Workers Scripts Edit, D1 Edit, Workers R2 Storage Edit (+ wrangler's basic account/user read); no zone/DNS/routes; stored only in the password manager and the GitHub `staging` environment.
- [ ] Live — the production Cloudflare tokens/secrets are never used for staging and the staging token is never added to a production GitHub environment.

## 1. Resource isolation
- [x] Local — staging Worker, D1, R2 are declared only inside `[env.staging]`; wrangler does not inherit bindings/vars/triggers; dry run prints distinct resources (`hayali-staging`, `hayali-shop-files-staging`) and no schedule.
- [x] Local — preflight fails on a reused Worker name, DB name/id, bucket, reader URL, bot username, production origin, cron triggers, or a secret defined as a var (`test/staging.test.mjs`, mutation-checked).
- [x] Local — guards in `staging-assets.mjs`, `verify-r2-assets.mjs --bucket`, `staging-preflight.mjs --print-commands` reject production names/ids; `d1-migrate-one.mjs` is environment-aware (production mode = `hayali` only; `--env staging` = staging DB only with explicit confirmation; cross-environment names/ids refused before any wrangler call).
- [x] Local — staging workflow policy: environment `staging`, only `STAGING_*` secrets, `--env staging` on every wrangler call, no production gate, manual trigger only, inputs never interpolated in shell.
- [ ] Live — `d1 list` / `r2 bucket list` show the staging resources as separate entries; ids differ from production.
- [x] Account-level risk resolved by decision A (separate account); the same-account option is documented as rejected in `STAGING_ARCHITECTURE.md` §4.2.

## 2. Secrets
- [x] Local — no secret value in Git (existing policy test scans Worker, scripts, workflows, docs; wrangler.toml defines no secrets).
- [ ] Live — exactly these six exist in staging: `SHOP_TG_TOKEN` (test bot), `SHOP_TG_WEBHOOK_SECRET`, `SHOP_OWNER_ID`, `SHOP_PAYMENT_INSTRUCTIONS`, `RATE_SALT`, `BOT_API_KEY`; all new random values, none copied from production.
- [ ] Live — **absent** in staging: `TG_TOKEN, TG_CHANNEL, TG_OWNER_ID, TG_WEBHOOK_SECRET, BREVO_API_KEY, MAIL_FROM` (so no channel post, owner report, site-bot message or e-mail can leave staging).
- [ ] Live — secret entry only via hidden prompts; nothing pasted in chat, terminal history or logs; test bot token revocable via BotFather.
- [ ] Production secrets are never read, rotated or deleted by any staging step.

## 3. Telegram and webhook
- [x] Local — webhook requires the path secret **and** the header secret (constant-time), fails closed (503) if the secret is missing/weak (≥16 chars `[A-Za-z0-9_-]`), de-duplicates updates, drops floods, ignores blocked users, owner-only approvals.
- [ ] Live — the test bot is a different bot; `getWebhookInfo` for the test token shows only the staging URL; the production bot's polling is untouched (Termux keeps running; do not register any webhook with the production token).
- [ ] Live — `/setup-shop/<secret>` opened once only, then not shared.

## 4. Reader
- [x] Local — initData HMAC + 5-minute freshness, session token stored hashed, 15-minute expiry, purchase check per request, per-minute and per-session budgets, `no-store`/`nosniff`/`no-referrer`, zero-byte pages never served.
- [ ] Live — a stranger/other buyer gets 403; expired/invalid tokens 403/404; watermark label visible; remember the watermark is a deterrent, not DRM.

## 5. Data and payments
- [x] Local — seed has only synthetic accounts (reserved fake id range) and `STG-*` coupons; no e-mails, no tokens; assets are synthetic (<1 MB).
- [ ] Live — `SHOP_PAYMENT_INSTRUCTIONS` states "TEST ONLY"; no payment method is configured; testers never send money.
- [ ] Live — no production customer is invited to the test bot; the bot username is not published on the website or channel.

## 6. Rate limits, logging, access
- [x] Local — rate limits: 30 messages/min per user, reader 10 sessions/10 min, 60 pages/min, 3× page count per session; cron error logs redacted (`errText`).
- [ ] Live — `wrangler tail --env staging` shows no token, secret or full URL with a token during a full test run.
- [ ] GitHub `staging` environment: optional required reviewers; only the owner can approve; workflow is manual-only.

## 7. Cost and cleanup
- [ ] Resources documented with names; cleanup procedure in `STAGING_SETUP_GUIDE.md` §11 followed when testing ends (Worker, D1, bucket, bot, GitHub secrets, temporary site copy).
- [ ] Check the current Cloudflare pricing/plan limits before creation (no figure is asserted in these documents).
