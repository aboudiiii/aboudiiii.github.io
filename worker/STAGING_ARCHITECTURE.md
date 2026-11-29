# Staging architecture (isolated)

Purpose: test the new ShopBot and the protected reader end to end without any possible effect on production customers, data, files, secrets, the Telegram bot or the website. **Nothing described here exists in Cloudflare yet**: a read-only listing confirmed that the account has exactly one D1 database (the production one) and one R2 bucket (the production one), and no staging Worker. Every staging resource below must be created after explicit approval (see `STAGING_SETUP_GUIDE.md`).

## 1. Production resources (inventory, no identifiers)

| Resource | Production | Where it is declared |
|---|---|---|
| Worker | `hayali-reviews` (old code deployed; new ShopBot **not** deployed) | `wrangler.toml` top level |
| D1 | `hayali` (binding `DB`), migrations 0001–0011 applied, 16 products, shop tables empty | `[[d1_databases]]` |
| R2 | `hayali-shop-files` (binding `SHOP_FILES`), private, 534 verified objects | `[[r2_buckets]]` |
| Schedules | 3 crons (05:00, 11:00, 17:00 UTC): owner report, channel post, housekeeping | `[triggers]` |
| Public vars | `ALLOWED_ORIGINS`, `SITE_URL`, `CHANNEL_URL`, `MAIL_FROM_NAME`, `SHOP_READER_URL`, `SHOP_BOT_USERNAME` | `[vars]` |
| Worker secrets (names) | `BOT_API_KEY, RATE_SALT, SHOP_TG_TOKEN, SHOP_TG_WEBHOOK_SECRET, TG_CHANNEL, TG_OWNER_ID, TG_TOKEN, TG_WEBHOOK_SECRET`; **missing**: `SHOP_OWNER_ID`, `SHOP_PAYMENT_INSTRUCTIONS` | Cloudflare (never in Git) |
| Telegram | legacy polling bot on Termux (untouched); `SHOP_TG_TOKEN` is the real SmartZaki_Bot token | outside the repo |
| Workflows | `deploy-worker`, `d1-migrate`, `worker-secrets`, `clear-feedback` (production gate + environments), `telegram-post` (manual), `test-worker`, `check-site` | `.github/workflows/` |
| Webhook paths | `/shop-tg/<secret>`, `/setup-shop/<secret>` (ShopBot), `/tg/<secret>`, `/setup/<secret>` (site bot) | `src/index.js` |

## 2. Staging resources (to create)

| Resource | Staging | Why it cannot collide |
|---|---|---|
| Worker | `hayali-reviews-staging` (`[env.staging]`, `workers_dev = true`) | different name → different URL, different secret store |
| D1 | `hayali-staging` (binding `DB` inside `[[env.staging.d1_databases]]`) | own database id; empty; migrations 0001–0011 + synthetic seed |
| R2 | `hayali-shop-files-staging` (binding `SHOP_FILES`) | own bucket; synthetic assets only |
| Schedules | **none** (`[env.staging.triggers] crons = []`) | the channel post and owner report can never run from staging |
| Vars | `STAGING="true"`, `ALLOWED_ORIGINS` = local origins only, `SITE_URL` local, `SHOP_READER_URL` = staging Worker, `SHOP_BOT_USERNAME` = test bot, `CHANNEL_URL=""` | wrangler does not inherit vars; all are declared explicitly |
| Secrets (names) | `SHOP_TG_TOKEN` (**test bot**), `SHOP_TG_WEBHOOK_SECRET` (new), `SHOP_OWNER_ID` (test owner), `SHOP_PAYMENT_INSTRUCTIONS` ("TEST ONLY"), `RATE_SALT` (new), `BOT_API_KEY` (new) | set with `wrangler secret put … --env staging` |
| **Never set in staging** | `TG_TOKEN, TG_CHANNEL, TG_OWNER_ID, TG_WEBHOOK_SECRET, BREVO_API_KEY, MAIL_FROM` | without them the channel post, owner reports, site bot and e-mail login cannot reach real people |
| Telegram | a **new** test bot from BotFather and a separate owner account | production bot is never used |
| GitHub | environment `staging`, secrets `STAGING_CLOUDFLARE_API_TOKEN`, `STAGING_CLOUDFLARE_ACCOUNT_ID`, variable `STAGING_WORKER_URL`; workflow `.github/workflows/staging.yml` | separate names; the workflow policy test forbids production references |

## 3. Isolation layers (defence in depth)

1. **Configuration**: `[env.staging]` declares its own name, D1, R2, vars and no triggers. Wrangler does not inherit bindings, vars or triggers into environments; a wrangler dry run (`deploy --env staging --dry-run`) printed `DB (hayali-staging)` and `SHOP_FILES (hayali-shop-files-staging)` and no schedule, whereas the production dry run prints the production names.
2. **Preflight** (`scripts/staging-preflight.mjs`, offline, also run by `staging.yml`): fails if staging reuses the production Worker name, database name or id, bucket, reader URL, bot username or website origin, has cron triggers, defines a secret as a var, or if the staging workflow references a production environment/secret/resource or calls wrangler without `--env staging`.
3. **Script guards** (`scripts/lib/staging-guard.mjs`): `staging-assets.mjs` and `verify-r2-assets.mjs --bucket` accept only a bucket whose name contains `staging` and is not the production bucket; any command line mentioning a production resource is rejected; `d1-migrate-one.mjs` is environment-aware: production mode accepts only `hayali`; `--env staging` accepts only the staging database declared in `[env.staging]` after `--confirm-staging "MIGRATE STAGING hayali-staging"`, uses the staging id, passes `--env staging` to every wrangler call, checks the staging bucket for 0010, and never falls back to production.
4. **Secrets**: separate secret stores per Worker/environment; separate bot token, webhook secret, salt and API key; the forbidden list above is documented and checked by review.
5. **Telegram**: a different bot token means a different bot; the staging webhook URL contains the staging secret and is registered only with the test token.
6. **Data**: no production data is copied; the seed contains only synthetic accounts in a reserved fake id range and test coupons; assets are tiny synthetic files with the same keys as production.

## 4. Residual isolation limits (be aware)

- **Same Cloudflare account**: Cloudflare API tokens cannot be restricted to a single Worker, D1 database or bucket name. A token used for staging in the same account *could* be misused against production resources by a person or script that ignores the guards. Strongest isolation = a **separate Cloudflare account** for staging (the same configuration works with different ids and no shared tokens). If the same account is used, create a dedicated token for staging, keep it only as the `staging` GitHub environment secret, and never use the production token for staging commands.
- `workers.dev` subdomain: the staging reader URL in `wrangler.toml` assumes the same account subdomain as production. In a separate account, update `SHOP_READER_URL` (the preflight requires it to contain `staging`).
- Staging uses the real Telegram network (a real test bot): rate limits and delays are Telegram's.

## 5. Data flow in staging

Test customer (Telegram test account) → test bot → `https://hayali-reviews-staging.<subdomain>.workers.dev/shop-tg/<staging secret>` (header secret verified) → staging Worker → staging D1 / staging R2 → replies through the test bot token. Owner approval comes from the test owner id. The reader Mini App is served by the staging Worker and signs sessions with the **test** bot token. Website integration is exercised with a local copy of the site pointed at the staging Worker (see the setup guide); the published website is never changed.

## 6. Cost and resource estimate

Expected footprint: 1 Worker, 1 D1 database (≈ 30 tables/indexes, a few hundred rows), 1 R2 bucket with 534 tiny synthetic objects (**< 1 MB**, measured: 838 KB generated locally), tens to hundreds of requests per test session, no cron invocations, no e-mail. Workers, D1 and R2 each include free allowances and R2 has no egress fee; at this volume the expected cost is negligible, but **check your plan and the current pricing pages before creating the resources** — no pricing figure is asserted here. Idle resources keep existing, so run the cleanup procedure when testing is over.
