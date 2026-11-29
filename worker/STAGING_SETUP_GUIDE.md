# Staging setup guide

**Status: nothing below has been executed.** Every command that creates, writes or deploys something needs your explicit approval first. Run commands from `worker/` in PowerShell. Replace nothing inside `<…>` with a real secret in chat, in Git or in a log: secrets are typed only at wrangler's hidden prompt.

## 0. Safety rules for the whole procedure
- Staging commands always carry `--env staging` (or an explicit staging name). If a command would mention `hayali`, `hayali-shop-files` or `hayali-reviews` without `-staging`, stop.
- Run `node scripts/staging-preflight.mjs` before every stage; it must print `PREFLIGHT OK`.
- Never set `TG_TOKEN`, `TG_CHANNEL`, `TG_OWNER_ID`, `TG_WEBHOOK_SECRET`, `BREVO_API_KEY` or `MAIL_FROM` in staging.
- The production bot, the Termux process, the production Worker and the website are not touched at any step.

## 1. Create the Telegram test bot (you, in Telegram)
1. Open `@BotFather`, send `/newbot`, choose a name such as `Hayali Staging Test` and a username ending in `bot` that is **not** SmartZaki_Bot. Keep the token in your password manager; do not paste it anywhere except the hidden `wrangler secret put` prompt.
2. Create or pick a **separate Telegram account** for the test owner (second phone/number or a test account). Get its numeric id (for example by messaging `@userinfobot` from that account). This is `SHOP_OWNER_ID` for staging.
3. Optionally set the bot's menu/description in BotFather; do not enable payments.
4. Put the bot **username** (without `@`) into `wrangler.toml` → `[env.staging.vars] SHOP_BOT_USERNAME`.

## 2. Create the staging resources (needs your approval — each creates something in Cloudflare)
```powershell
node scripts/staging-preflight.mjs
node node_modules/wrangler/bin/wrangler.js d1 create hayali-staging
```
Copy the printed `database_id` into `wrangler.toml` → `[[env.staging.d1_databases]] database_id`, then:
```powershell
node node_modules/wrangler/bin/wrangler.js r2 bucket create hayali-shop-files-staging
node scripts/staging-preflight.mjs --require-provisioned
```
The last command must say `PREFLIGHT OK` (it fails while placeholders remain, and fails if any staging value equals a production value).

## 3. Initialise the staging database (staging only)
```powershell
node node_modules/wrangler/bin/wrangler.js d1 migrations apply DB --env staging --remote
node node_modules/wrangler/bin/wrangler.js d1 execute DB --env staging --remote --file staging/seed.sql
```
Expected: migrations 0001–0011 applied, 16 products, 7 countries, 5 test coupons (`STG-VALID10`, `STG-LAST1`, `STG-FULL`, `STG-EXPIRED`, `STG-OFF`), 4 synthetic accounts, marker `shop_meta('environment')='staging'`. Alternative, one migration at a time with the same safeguards as production (sha256, bookmark, next-pending order) **plus** an explicit staging mode:
```powershell
node scripts/d1-migrate-one.mjs --env staging --db hayali-staging --confirm-staging "MIGRATE STAGING hayali-staging" --file <migration> --sha256 <sha> --bookmark <bookmark> --confirm "APPLY <migration>"          # dry run
node scripts/d1-migrate-one.mjs ... --execute
```
Without `--env staging` the tool still only accepts the production database `hayali`; with `--env staging` it only accepts `hayali-staging` from `[env.staging]` (placeholder, production id, name mismatch, missing confirmation, or a production bucket all abort before any wrangler call). In staging mode migration 0010 is gated by the **staging** bucket check.

## 4. Upload the synthetic assets (staging bucket only)
```powershell
node scripts/staging-assets.mjs --upload            # dry run: lists 534 objects, uploads nothing
node scripts/staging-assets.mjs --upload --execute  # uploads 534 tiny synthetic objects to hayali-shop-files-staging
node scripts/verify-r2-assets.mjs --bucket hayali-shop-files-staging   # read-only: expect 534/534 OK
```
The files are watermarked stand-ins ("STAGING TEST FILE"), real 1×1 WebP pages and minimal covers; keys equal production's so the code paths are identical. No production object is read, copied or changed.

## 5. Staging secrets (hidden prompts; values never shown)
```powershell
node node_modules/wrangler/bin/wrangler.js secret put SHOP_TG_TOKEN --env staging              # test bot token
node node_modules/wrangler/bin/wrangler.js secret put SHOP_TG_WEBHOOK_SECRET --env staging      # NEW random 32+ chars [A-Za-z0-9_-]
node node_modules/wrangler/bin/wrangler.js secret put SHOP_OWNER_ID --env staging               # test owner numeric id
node node_modules/wrangler/bin/wrangler.js secret put SHOP_PAYMENT_INSTRUCTIONS --env staging   # e.g. "TEST ONLY - do not pay"
node node_modules/wrangler/bin/wrangler.js secret put RATE_SALT --env staging                   # NEW random
node node_modules/wrangler/bin/wrangler.js secret put BOT_API_KEY --env staging                 # NEW random
node node_modules/wrangler/bin/wrangler.js secret list --env staging                            # names only; must show exactly these six
```
Generate random values locally without printing them to a shared log, e.g. `[Convert]::ToBase64String((1..32 | % {Get-Random -Max 256})) -replace '[+/=]','x'` and paste only into the prompt.

## 6. Deploy the staging Worker (needs your approval)
```powershell
node scripts/staging-preflight.mjs --require-provisioned
npm test
node node_modules/wrangler/bin/wrangler.js deploy --env staging --dry-run --outdir "$env:TEMP\staging-build"
node node_modules/wrangler/bin/wrangler.js deploy --env staging
```
Health (read-only): `GET <staging url>/api/stats` → 200, `GET <staging url>/reader` → 200, `POST <staging url>/shop-tg/x` → 403/404/503.
Alternatively use the GitHub workflow **Staging (isolated test environment)** (section 9).

## 7. Register the TEST bot webhook (needs your approval)
Open once in a browser: `https://hayali-reviews-staging.<account-subdomain>.workers.dev/setup-shop/<SHOP_TG_WEBHOOK_SECRET>`. It registers the webhook for the bot whose token is in the **staging** secret store only. The production bot is a different token; its Termux polling is unaffected. Confirm with the test bot: `/start`.

## 8. Website integration (local preview, nothing published)
```powershell
$p = Join-Path $env:TEMP 'hayali-site-staging'; Copy-Item .. $p -Recurse -Exclude node_modules,.git
# edit $p\assets\config.js: set window.HAYALI_API to the staging Worker URL (never edit the repository copy)
cd $p; python -m http.server 8080
```
Open `http://localhost:8080`. The staging Worker allows only the `localhost:8080` origins (`ALLOWED_ORIGINS`). The site's strict CSP already allows `https://*.workers.dev`. Delete the temporary folder afterwards.

## 9. GitHub (you, in the repository settings — not done automatically)
1. Settings → Environments → New environment `staging` (add Required reviewers if you want an approval step).
2. Environment secrets: `STAGING_CLOUDFLARE_API_TOKEN`, `STAGING_CLOUDFLARE_ACCOUNT_ID` (a token dedicated to staging; ideally from a separate Cloudflare account — see the architecture document). Environment variable: `STAGING_WORKER_URL` (https URL of the staging Worker).
3. Run **Actions → Staging (isolated test environment)**: with `deploy` unticked it only runs tests and the preflight; to deploy tick `deploy` and type `DEPLOY STAGING`.

## 10. Staging deployment checklist
- [ ] Test bot created; owner test account id known; token stored only in a password manager.
- [ ] `staging-preflight --require-provisioned` → OK; `npm test` → all pass.
- [ ] D1 migrated + seeded (counts as in section 3).
- [ ] R2 staging verify → 534/534.
- [ ] `secret list --env staging` shows exactly six names; none of the forbidden six.
- [ ] Dry run bindings show `hayali-staging` and `hayali-shop-files-staging`; no schedule.
- [ ] Deployed; health checks pass; webhook registered with the test token.
- [ ] Execute `STAGING_TEST_PLAN.md` and record results.
- [ ] Production bot still answers customers (send a message from a normal account; do not stop Termux).

## 11. Cleanup (when testing is finished — each step deletes staging resources only)
```powershell
node node_modules/wrangler/bin/wrangler.js delete --env staging                       # removes the staging Worker and its secrets
node node_modules/wrangler/bin/wrangler.js d1 delete hayali-staging                  # asks for confirmation; staging database only
node node_modules/wrangler/bin/wrangler.js r2 object delete hayali-shop-files-staging/<key>   # or empty via dashboard, then:
node node_modules/wrangler/bin/wrangler.js r2 bucket delete hayali-shop-files-staging
```
Also: BotFather `/deletebot` (or `/revoke`) for the test bot, delete the GitHub `staging` environment secrets, remove the temporary site copy. Before running any delete, check the name ends in `-staging`; the production names are never used in this guide.

## 12. Exact next command (nothing created yet)
`node scripts/staging-preflight.mjs` (read-only), then, **after your approval**, `node node_modules/wrangler/bin/wrangler.js d1 create hayali-staging`.
