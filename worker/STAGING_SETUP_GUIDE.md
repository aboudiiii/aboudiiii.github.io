# Staging setup guide

**Status: steps 1-9 below have been executed for staging (see the verified status table).** Every command that creates, writes or deploys something needs your explicit approval first. Architecture decision (see `STAGING_ARCHITECTURE.md` §4): **staging lives in its own, separate Cloudflare account.** Run commands from `worker/` in PowerShell. Never put a token or secret in chat, Git or a log: secrets are typed only at wrangler's hidden prompt.

## Verified staging status (2026-12-03, from command output)

| Item | State |
|---|---|
| Staging Cloudflare account | exists, separate from production (account IDs differ; `[env.staging] account_id` is pinned) |
| D1 `hayali-staging` | exists; id matches `wrangler.toml`; migrations 0001-0012 applied (0012 applied to staging only); synthetic seed present (16 products, 7 countries, environment marker `staging`); `usd_iqd_rate` = 1500 |
| R2 `hayali-shop-files-staging` | exists; 534/534 expected objects verified (read-only check) |
| Worker `hayali-reviews-staging` | deployed with `--env staging` from main `2c0c8cc`; no cron triggers; bindings are staging-only |
| Secret names configured | `SHOP_TG_TOKEN`, `SHOP_TG_WEBHOOK_SECRET`, `SHOP_OWNER_ID`, `SHOP_PAYMENT_INSTRUCTIONS`, `SHOP_RECEIPTS_CHANNEL_ID`, `RATE_SALT`, `BOT_API_KEY`; also `SHOP_DIAGNOSTIC_SECRET` (not read by any repository code; purpose to be confirmed by the owner before removal) |
| Telegram webhook | NOT yet verified: registration needs the secret in the URL (`/setup-shop/<secret>`), so only the owner can do it; then check with `getWebhookInfo`. Update this row after that check |
| Production | untouched: no migration, deploy, secret, webhook or data change |

Where the rest of this document says a resource is "to create" or "placeholder", read it as historical; the table above is current.

## 0. Safety rules for the whole procedure
- Staging commands carry `--env staging` (or an explicit `-staging` name). If a command would mention `hayali`, `hayali-shop-files` or `hayali-reviews` without `-staging`, stop.
- Run `node scripts/staging-preflight.mjs` before every stage; it must print `PREFLIGHT OK`.
- Never set `TG_TOKEN`, `TG_CHANNEL`, `TG_OWNER_ID`, `TG_WEBHOOK_SECRET`, `BREVO_API_KEY` or `MAIL_FROM` in staging.
- The production bot, the Termux process, the production Worker, the production account and the website are not touched at any step.
- **This machine's wrangler OAuth login is the PRODUCTION account.** Commands that take the account from the credentials (`d1 create`, `r2 bucket create`) would create resources there. Before any create command, run the checks in step 3.

## 1. Provisioning order (each step needs a resource from the previous one)
1 account → 2 API token → 3 credential check → 4 D1 → 5 R2 → 6 pin `account_id`, then migrate + seed + assets → 7 test bot → 8 deploy Worker (fails closed without secrets) → 9 secrets → 10 webhook → 11 GitHub environment → 12 tests.
Do not create a later resource before the earlier one has been validated.

## 2. Create the staging Cloudflare account and token (you, in the dashboard — approval needed)
1. Sign up a **new** Cloudflare account (a different e-mail/organisation name from production, e.g. "Hayali Staging"). Do not add it as a member of the production account or vice-versa.
2. Choose the account's `workers.dev` subdomain when prompted (Workers & Pages). Note the final URL pattern `https://hayali-reviews-staging.<staging-subdomain>.workers.dev`.
3. Create an **account API token** in the staging account (expiry date set), starting from the "Edit Cloudflare Workers" template and adding **D1 Edit** and **Workers R2 Storage Edit** (the dashboard may label them "Write"). No zone, DNS or routes permissions. Store it in your password manager only.
4. Check R2 availability for the new account (R2 may ask for a payment method on a new account — confirm before relying on it).

## 3. Credential check (mandatory before any create command)
```powershell
$env:CLOUDFLARE_API_TOKEN  = Read-Host "staging token"      # paste the STAGING token at the prompt; do not log it
$env:CLOUDFLARE_ACCOUNT_ID = "<staging account id>"          # 32 hex characters, from the staging dashboard
node node_modules/wrangler/bin/wrangler.js whoami
```
`whoami` must list **only the staging account**. If it shows the production account name, **stop** (close the shell and start again). Keep these variables only in this shell session; never in Git or the PowerShell profile. Optionally `$env:HAYALI_PRODUCTION_ACCOUNT_ID="<production id>"` so the preflight can reject a staging `account_id` equal to it.

## 4. Create the staging D1 database (approval needed)
```powershell
node scripts/staging-preflight.mjs
node node_modules/wrangler/bin/wrangler.js d1 create hayali-staging
node node_modules/wrangler/bin/wrangler.js d1 list        # validation: shows hayali-staging only (a fresh account has no production database)
```
Copy the printed `database_id` into `wrangler.toml` → `[[env.staging.d1_databases]] database_id`.

## 5. Create the staging R2 bucket (approval needed)
```powershell
node node_modules/wrangler/bin/wrangler.js r2 bucket create hayali-shop-files-staging
node node_modules/wrangler/bin/wrangler.js r2 bucket list  # validation: hayali-shop-files-staging only
```
The bucket stays private (no public access, no custom domain).

## 6. Pin the account, then initialise data (staging only)
Edit `wrangler.toml` → `[env.staging] account_id` = the staging account id, and `SHOP_READER_URL` = the staging Worker URL from step 2 (it must contain `staging` and must **not** end with the production account's `workers.dev` subdomain). Then:
```powershell
node scripts/staging-preflight.mjs                           # remaining PENDING: bot username only
node node_modules/wrangler/bin/wrangler.js d1 migrations apply DB --env staging --remote
node node_modules/wrangler/bin/wrangler.js d1 execute DB --env staging --remote --file staging/seed.sql
node scripts/staging-assets.mjs --upload                      # dry run: lists 534 objects
node scripts/staging-assets.mjs --upload --execute            # tiny synthetic objects, staging bucket only
node scripts/verify-r2-assets.mjs --bucket hayali-shop-files-staging   # read-only: expect 534/534 OK
```
Expected after migrations and seed: migrations 0001–0012 applied, 16 products, 7 countries, 5 test coupons (`STG-VALID10`, `STG-LAST1`, `STG-FULL`, `STG-EXPIRED`, `STG-OFF`), 4 synthetic accounts, marker `shop_meta('environment')='staging'`.
One-migration-at-a-time alternative with the production safeguards (sha256, bookmark, next-pending order) plus staging confirmation:
```powershell
node scripts/d1-migrate-one.mjs --env staging --db hayali-staging --confirm-staging "MIGRATE STAGING hayali-staging" --file <migration> --sha256 <sha> --bookmark <bookmark> --confirm "APPLY <migration>"          # dry run
node scripts/d1-migrate-one.mjs ... --execute
```
Without `--env staging` that tool accepts only the production database; with it, only `hayali-staging` from `[env.staging]`.

## 7. Create the Telegram test bot (you, in Telegram)
1. `@BotFather` → `/newbot`, a username ending in `bot` that is **not** SmartZaki_Bot. Keep the token in your password manager.
2. Use a **separate Telegram account** as test owner; get its numeric id (for example from `@userinfobot`). That is staging `SHOP_OWNER_ID`.
3. Put the bot username (without `@`) into `wrangler.toml` → `[env.staging.vars] SHOP_BOT_USERNAME`. Do not enable payments.

## 8. Deploy the staging Worker (approval needed) — it fails closed without secrets
```powershell
node scripts/staging-preflight.mjs --require-provisioned     # must say PREFLIGHT OK
npm test
node node_modules/wrangler/bin/wrangler.js deploy --env staging --dry-run --outdir "$env:TEMP\staging-build"
node node_modules/wrangler/bin/wrangler.js deploy --env staging
```
Without secrets the shop endpoints answer 503 "not configured" (covered by tests). Health (read-only): `GET <staging url>/api/stats`, `GET <staging url>/reader` (200); `POST <staging url>/shop-tg/x` → 403/404/503. A plain `wrangler deploy` without `--env` prints a "multiple environments" warning and targets the top-level (production) configuration — never use it for staging.

## 9. Staging secrets (hidden prompts; values never shown)
```powershell
node node_modules/wrangler/bin/wrangler.js secret put SHOP_TG_TOKEN --env staging              # test bot token
node node_modules/wrangler/bin/wrangler.js secret put SHOP_TG_WEBHOOK_SECRET --env staging      # NEW random 32+ chars [A-Za-z0-9_-]
node node_modules/wrangler/bin/wrangler.js secret put SHOP_OWNER_ID --env staging               # test owner numeric id
node node_modules/wrangler/bin/wrangler.js secret put SHOP_PAYMENT_INSTRUCTIONS --env staging   # "TEST ONLY - do not pay"
node node_modules/wrangler/bin/wrangler.js secret put RATE_SALT --env staging                   # NEW random
node node_modules/wrangler/bin/wrangler.js secret put BOT_API_KEY --env staging                 # NEW random
node node_modules/wrangler/bin/wrangler.js secret list --env staging                            # names only: exactly these six
```
Generate random values locally without echoing them, for example `[Convert]::ToBase64String((1..32 | % {Get-Random -Max 256})) -replace '[+/=]','x'`, and paste only into the prompt.

## 10. Register the TEST bot webhook (approval needed)
Open once in a browser: `https://hayali-reviews-staging.<staging-subdomain>.workers.dev/setup-shop/<SHOP_TG_WEBHOOK_SECRET>`. It registers the webhook for the bot whose token is in the **staging** secret store only. The production bot has a different token; its Termux polling is unaffected. Confirm with `/start` on the test bot.

## 11. GitHub environment (you, repository settings — approval needed)
1. Settings → Environments → `staging` (Required reviewers optional).
2. Environment secrets `STAGING_CLOUDFLARE_API_TOKEN`, `STAGING_CLOUDFLARE_ACCOUNT_ID` (the staging account's token and id); variable `STAGING_WORKER_URL`.
3. Run **Actions → Staging (isolated test environment)**: with `deploy` unticked it only tests and runs the preflight; to deploy tick `deploy` and type `DEPLOY STAGING`.

## 12. Website integration (local preview, nothing published)
```powershell
$p = Join-Path $env:TEMP 'hayali-site-staging'; Copy-Item .. $p -Recurse -Exclude node_modules,.git
# edit $p\assets\config.js: window.HAYALI_API = the staging Worker URL (never edit the repository copy)
cd $p; python -m http.server 8080
```
Open `http://localhost:8080`; the staging Worker allows only the local origins. Delete the temporary folder afterwards.

## 13. Staging deployment checklist
- [x] Separate staging account exists; account IDs differ from production and the staging account was explicitly selected for provisioning commands.
- [x] `staging-preflight --require-provisioned` → PREFLIGHT OK; Worker tests: 205 passed, 0 failed, 1 skipped.
- [x] D1 migrations 0001–0012 applied to staging; synthetic seed confirmed; R2 staging verify 534/534.
- [x] Required staging secrets are present; forbidden production secrets are absent. Two extra names (`SHOP_RECEIPTS_CHANNEL_ID`, `SHOP_DIAGNOSTIC_SECRET`) also exist; confirm the purpose of `SHOP_DIAGNOSTIC_SECRET` before considering removal.
- [x] Deploy dry-run bindings showed `hayali-staging` / `hayali-shop-files-staging` and no schedule.
- [x] Staging Worker deployed and HTTP health/config/cart-route checks passed. [ ] Webhook registered and verified with the dedicated test bot.
- [ ] `STAGING_TEST_PLAN.md` executed and results recorded.
- [ ] Production bot still answers customers (send a normal message; do not stop Termux).

## 14. Cleanup (staging resources only)
Close the staging shell (clears the token variables), then, with `whoami` showing the staging account:
```powershell
node node_modules/wrangler/bin/wrangler.js delete --env staging
node node_modules/wrangler/bin/wrangler.js d1 delete hayali-staging
node node_modules/wrangler/bin/wrangler.js r2 bucket delete hayali-shop-files-staging   # empty it first
```
Then revoke the API token, delete the GitHub `staging` environment secrets, BotFather `/deletebot` for the test bot, remove the temporary site copy; optionally close the staging account. Because staging is a separate account, deleting it removes everything at once.

## 15. Exact next action (provisioning complete; live Telegram test pending)
The staging account, D1, R2, required secrets, migration 0012 and Worker deployment are recorded as complete in the verified status table above. Do **not** repeat resource creation or migration commands. The next controlled action is to verify that `SHOP_TG_TOKEN` is the dedicated `HayaliStagingBot` token, then register the webhook using `GET https://hayali-reviews-staging.iraqivip.workers.dev/setup-shop/<SHOP_TG_WEBHOOK_SECRET>` and confirm `getWebhookInfo` points only to the staging `/shop-tg/` endpoint. The owner must enter secrets locally through hidden prompts; never put them in GitHub, chat, shell command arguments or logs. Then execute `STAGING_TEST_PLAN.md` using a local site copy configured to the staging Worker. Production resources and the real bot must remain untouched.
