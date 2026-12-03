# Staging architecture (isolated)

Account decision: **staging runs in a separate Cloudflare account** (section 4). Purpose: test the new ShopBot and the protected reader end to end without any possible effect on production customers, data, files, secrets, the Telegram bot or the website. **Nothing described here exists in Cloudflare yet**: a read-only listing confirmed that the account has exactly one D1 database (the production one) and one R2 bucket (the production one), and no staging Worker. Every staging resource below must be created after explicit approval (see `STAGING_SETUP_GUIDE.md`).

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

## 1. Production resources (inventory, no identifiers)

| Resource | Production | Where it is declared |
|---|---|---|
| Worker | `hayali-reviews` (old code deployed; new ShopBot **not** deployed) | `wrangler.toml` top level |
| D1 | `hayali` (binding `DB`), migrations 0001–0011 applied; 0012 is a pending local change, 16 products, shop tables empty | `[[d1_databases]]` |
| R2 | `hayali-shop-files` (binding `SHOP_FILES`), private, 534 verified objects | `[[r2_buckets]]` |
| Schedules | 3 crons (05:00, 11:00, 17:00 UTC): owner report, channel post, housekeeping | `[triggers]` |
| Public vars | `ALLOWED_ORIGINS`, `SITE_URL`, `CHANNEL_URL`, `MAIL_FROM_NAME`, `SHOP_READER_URL`, `SHOP_BOT_USERNAME` | `[vars]` |
| Worker secrets (names) | `BOT_API_KEY, RATE_SALT, SHOP_TG_TOKEN, SHOP_TG_WEBHOOK_SECRET, TG_CHANNEL, TG_OWNER_ID, TG_TOKEN, TG_WEBHOOK_SECRET`; **missing**: `SHOP_OWNER_ID`, `SHOP_PAYMENT_INSTRUCTIONS` | Cloudflare (never in Git) |
| Telegram | legacy polling bot on Termux (untouched); `SHOP_TG_TOKEN` is the real SmartZaki_Bot token | outside the repo |
| Workflows | `deploy-worker`, `d1-migrate`, `worker-secrets`, `clear-feedback` (production gate + environments), `telegram-post` (manual), `test-worker`, `check-site` | `.github/workflows/` |
| Webhook paths | `/shop-tg/<secret>`, `/setup-shop/<secret>` (ShopBot), `/tg/<secret>`, `/setup/<secret>` (site bot) | `src/index.js` |

## 2. Staging resources (created and verified)

| Resource | Staging | Why it cannot collide |
|---|---|---|
| Worker | `hayali-reviews-staging` (`[env.staging]`, `workers_dev = true`, `account_id` = staging account) | different name, different account, different URL and secret store |
| D1 | `hayali-staging` (binding `DB` inside `[[env.staging.d1_databases]]`) | own database id; empty; migrations 0001–0012 + synthetic seed |
| R2 | `hayali-shop-files-staging` (binding `SHOP_FILES`) | own bucket; synthetic assets only |
| Schedules | **none** (`[env.staging.triggers] crons = []`) | the channel post and owner report can never run from staging |
| Vars | `STAGING="true"`, `ALLOWED_ORIGINS` = local origins only, `SITE_URL` local, `SHOP_READER_URL` = staging Worker URL (placeholder until the staging account exists), `SHOP_BOT_USERNAME` = test bot, `CHANNEL_URL=""` | wrangler does not inherit vars; all are declared explicitly |
| Secrets (names) | `SHOP_TG_TOKEN` (**test bot**), `SHOP_TG_WEBHOOK_SECRET` (new), `SHOP_OWNER_ID` (test owner), `SHOP_PAYMENT_INSTRUCTIONS` ("TEST ONLY"), `RATE_SALT` (new), `BOT_API_KEY` (new) | set with `wrangler secret put … --env staging` |
| **Never set in staging** | `TG_TOKEN, TG_CHANNEL, TG_OWNER_ID, TG_WEBHOOK_SECRET, BREVO_API_KEY, MAIL_FROM` | without them the channel post, owner reports, site bot and e-mail login cannot reach real people |
| Telegram | a **new** test bot from BotFather and a separate owner account | production bot is never used |
| GitHub | environment `staging`, secrets `STAGING_CLOUDFLARE_API_TOKEN`, `STAGING_CLOUDFLARE_ACCOUNT_ID`, variable `STAGING_WORKER_URL`; workflow `.github/workflows/staging.yml` | separate names; the workflow policy test forbids production references |

## 3. Isolation layers (defence in depth)

1. **Configuration**: `[env.staging]` declares its own name, D1, R2, vars and no triggers. Wrangler does not inherit bindings, vars or triggers into environments; a wrangler dry run (`deploy --env staging --dry-run`) printed `DB (hayali-staging)` and `SHOP_FILES (hayali-shop-files-staging)` and no schedule, whereas the production dry run prints the production names.
2. **Account pin**: `[env.staging] account_id` is pinned to the staging account; the preflight requires it to be present, a 32-hex id, different from any production id, and refuses a staging URL under the production `workers.dev` subdomain.
3. **Preflight** (`scripts/staging-preflight.mjs`, offline, also run by `staging.yml`): fails if staging reuses the production Worker name, database name or id, bucket, reader URL, bot username or website origin, has cron triggers, defines a secret as a var, or if the staging workflow references a production environment/secret/resource or calls wrangler without `--env staging`.
4. **Script guards** (`scripts/lib/staging-guard.mjs`): `staging-assets.mjs` and `verify-r2-assets.mjs --bucket` accept only a bucket whose name contains `staging` and is not the production bucket; any command line mentioning a production resource is rejected; `d1-migrate-one.mjs` is environment-aware: production mode accepts only `hayali`; `--env staging` accepts only the staging database declared in `[env.staging]` after `--confirm-staging "MIGRATE STAGING hayali-staging"`, uses the staging id, passes `--env staging` to every wrangler call, checks the staging bucket for 0010, and never falls back to production.
5. **Secrets**: separate secret stores per Worker/environment; separate bot token, webhook secret, salt and API key; the forbidden list above is documented and checked by review.
6. **Telegram**: a different bot token means a different bot; the staging webhook URL contains the staging secret and is registered only with the test token.
7. **Data**: no production data is copied; the seed contains only synthetic accounts in a reserved fake id range and test coupons; assets are tiny synthetic files with the same keys as production.

## 4. Cloudflare account isolation — decision

**Decision: A — a separate Cloudflare account dedicated to staging.** Production stays in the current account and is never touched by staging credentials. Staging is pinned to its own account in `[env.staging] account_id`, and the preflight refuses a staging URL that lives under the production account's `workers.dev` subdomain.

### 4.1 What Cloudflare's documentation says about token scoping (read for this review)

| Fact | Status | Source |
|---|---|---|
| API tokens support **product-level** permissions and, *where available*, **resource-level** permissions; platform-level (whole account) is not available to API tokens | verified | [Workers roles and permissions](https://developers.cloudflare.com/workers/authorization/) |
| A token can be scoped to **one specific Worker** with the Editor role (automated deployment to that Worker); Editor cannot create or delete resources; **creating a new Worker needs Admin at the Workers product scope** | verified | same page |
| Deploying a Worker with bindings needs **no** permission on the bound D1/R2 resources | verified | same page |
| `D1 Read/Edit`, `Workers R2 Storage Read/Edit(Write)`, `Workers Scripts Read/Edit` are listed under the **Account** scope in the permission reference (the page uses both "Edit" and "Write" names — check the dashboard wording when creating the token) | verified | [API token permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/) |
| R2 tokens: *Object Read & Write / Object Read only* can be limited to chosen buckets, but only for the **S3-compatible API, "not the Cloudflare REST API"** | verified | [R2 authentication](https://developers.cloudflare.com/r2/api/tokens/) |
| **Per-database scoping for D1** | **not stated** in the pages read → treated as **not available** | — |
| Whether `wrangler r2 object put/get` works with a bucket-scoped S3 token | **not stated**; wrangler authenticates with `CLOUDFLARE_API_TOKEN` (REST), so a bucket-scoped token is assumed insufficient | — |
| The `workers.dev` subdomain is per account (production URL pattern `<worker>.<account-subdomain>.workers.dev`) | inferred from the production URL, not from a documentation quote | — |

Consequences: inside **one** account a token that can create a D1 database or run D1 queries is product-wide (every D1 database, including production's); R2 object operations through wrangler need an account-level R2 permission (all buckets); creating the staging Worker needs product-level Admin. A "narrowly scoped token" in the same account therefore **cannot be proven narrow** with the documented features.

### 4.2 Decision table

| Criterion | A. Separate staging account | B. Same account, dedicated resources, scoped token |
|---|---|---|
| D1 isolation | complete: production DB is in another account, unreachable with staging credentials | names only; any D1-capable token reaches `hayali` (per-DB scope not documented) |
| R2 isolation | complete | bucket-scoped tokens exist only for the S3 API; wrangler needs account-wide R2 permission |
| Worker isolation | complete; separate secret store, URL, logs, versions | per-Worker Editor token possible for *deploys*, but *creating* the Worker needs product Admin |
| API token permissions | account-wide token is acceptable because the account contains only staging | cannot be narrowed to staging for D1/R2 (see 4.1) |
| Account-level permissions | separate membership; staging owner role never grants production access | one membership/token surface for both environments |
| GitHub Actions security | `STAGING_*` secrets hold a token that is useless against production | a leaked staging token could modify production data |
| Secret separation | separate Cloudflare secret stores per account | separate per Worker, but same account audit/billing/token surface |
| `workers.dev` | separate subdomain (staging URL cannot look like production) | same subdomain as production |
| Operational complexity | second account/login to manage; set `SHOP_READER_URL`, `account_id`, token; use env-var auth per shell | simplest; no new account |
| Cost | second account; staging footprint is tiny (see §6); R2/D1 availability and any payment-method requirement on a new account must be checked at sign-up | no extra account; same bill |
| Risk of accidental production access | very low: wrong credentials fail with "account mismatch / not found" | real: one wrong flag or token = production write |
| Verifiable by tests | `account_id` pin + preflight + subdomain check | only naming guards |

**Why A:** the strongest property is that a staging mistake (wrong flag, leaked CI token, misused login) cannot reach production because the credentials do not exist in the production account. B relies on naming guards and on scoping features that the documentation does not offer for D1. The extra cost is a second free-tier account and one more login.

### 4.3 Required permissions for A

All in the **staging account only** (never in the production account):

| Permission | Scope | Used for | Note |
|---|---|---|---|
| Workers Scripts Edit (or Workers product Admin for the first deploy; Editor on the single Worker afterwards) | account / Worker | `deploy --env staging`, `secret put` | Admin needed once to *create* the Worker |
| D1 Edit | account (product) | create DB, migrations, seed | account-wide in staging = fine |
| Workers R2 Storage Edit (listed as "Write" in some places) | account (product) | bucket create, object put/get | S3-scoped tokens are not used |
| Account settings / user details read (wrangler's own whoami) | account | wrangler start-up | start from Cloudflare's "Edit Cloudflare Workers" template and add D1 and R2; confirm the exact names in the dashboard |
| Zone / DNS / Routes | — | **not granted** | staging uses `workers.dev` only |

Create the token with an expiry date and keep it only in (a) your password manager and (b) the GitHub `staging` environment secret `STAGING_CLOUDFLARE_API_TOKEN`. Production tokens (`CLOUDFLARE_API_TOKEN` in the production environments) are never used for staging.

### 4.4 Operational guard rails that make A safe on this machine

- This machine's wrangler OAuth login belongs to the **production** account. Staging commands must use the staging token through `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in that PowerShell session only, and `wrangler whoami` must show the staging account **before** any create command. Commands without `--env` (`d1 create`, `r2 bucket create`) take the account from the credentials, so this check is mandatory.
- `[env.staging] account_id` pins deploy/secret/d1/r2 commands that use `--env staging` to the staging account; the production OAuth session cannot satisfy it.
- `HAYALI_PRODUCTION_ACCOUNT_ID` (optional env var, never committed) lets the preflight reject a staging `account_id` equal to production's.

### 4.5 Wrangler behaviour to know

Adding `[env.staging]` makes a plain `wrangler deploy` (production, no `--env`) print a warning "Multiple environments are defined … no target environment was specified"; it still deploys the top-level (production) configuration — verified with `deploy --dry-run`, which printed `DB (hayali)` and `SHOP_FILES (hayali-shop-files)`. The production workflows are unchanged; the warning is expected.

### 4.6 Resource inventory (nothing exists yet; every creation needs explicit approval)

Run staging commands from `worker/` with `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` set to the **staging** account (see 4.4).

| # | Resource | Name | Account | Env | Purpose | Required permission | Creation | Verification | Approval |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Cloudflare account | e.g. "Hayali Staging" | new, dedicated | staging | holds every staging resource | account owner (you) | dashboard sign-up | dashboard shows only staging resources | **yes** |
| 2 | API token | `hayali-staging-deploy` | staging | staging | wrangler + CI | see 4.3 | dashboard → My Profile/Account API tokens | `wrangler whoami` lists the staging account only | **yes** |
| 3 | `workers.dev` subdomain | chosen at first Worker deploy | staging | staging | staging URL | account owner | dashboard (Workers & Pages → subdomain) | URL differs from production's | **yes** |
| 4 | D1 database | `hayali-staging` (binding `DB`) | staging | staging | synthetic shop data | D1 Edit | `node node_modules/wrangler/bin/wrangler.js d1 create hayali-staging` | `d1 list` shows `hayali-staging`; preflight `--require-provisioned` | **yes** |
| 5 | R2 bucket | `hayali-shop-files-staging` (binding `SHOP_FILES`) | staging | staging | synthetic assets | R2 Storage Edit | `node node_modules/wrangler/bin/wrangler.js r2 bucket create hayali-shop-files-staging` | `r2 bucket list`; `verify-r2-assets.mjs --bucket hayali-shop-files-staging` → 534/534 | **yes** |
| 6 | Worker | `hayali-reviews-staging` | staging | staging | ShopBot + reader | Workers Scripts Edit / Admin once | `node node_modules/wrangler/bin/wrangler.js deploy --env staging` (fails closed until secrets exist) | `GET /api/stats` 200, `POST /shop-tg/x` 403/404/503 | **yes** |
| 7 | Staging secrets | `SHOP_TG_TOKEN` (test bot), `SHOP_TG_WEBHOOK_SECRET`, `SHOP_OWNER_ID`, `SHOP_PAYMENT_INSTRUCTIONS`, `RATE_SALT`, `BOT_API_KEY` | staging | staging | runtime | Workers Scripts Edit | `wrangler secret put <NAME> --env staging` (hidden prompt) | `wrangler secret list --env staging` → exactly these six | **yes** |
| 8 | Telegram test bot | username ending `bot`, not SmartZaki_Bot | n/a | staging | customer/owner flows | BotFather (you) | `/newbot` in BotFather | `getWebhookInfo` for the test token shows only the staging URL | **yes** |
| 9 | GitHub environment | `staging` (secrets `STAGING_CLOUDFLARE_API_TOKEN`, `STAGING_CLOUDFLARE_ACCOUNT_ID`; variable `STAGING_WORKER_URL`) | n/a | staging | CI deploy | repo admin | Settings → Environments | workflow run with `deploy` unticked passes | **yes** |

## 5. Data flow in staging

Test customer (Telegram test account) → test bot → `https://hayali-reviews-staging.<subdomain>.workers.dev/shop-tg/<staging secret>` (header secret verified) → staging Worker → staging D1 / staging R2 → replies through the test bot token. Owner approval comes from the test owner id. The reader Mini App is served by the staging Worker and signs sessions with the **test** bot token. Website integration is exercised with a local copy of the site pointed at the staging Worker (see the setup guide); the published website is never changed.

## 6. Cost and resource estimate

Expected footprint: 1 Worker, 1 D1 database (≈ 30 tables/indexes, a few hundred rows), 1 R2 bucket with 534 tiny synthetic objects (**< 1 MB**, measured: 838 KB generated locally), tens to hundreds of requests per test session, no cron invocations, no e-mail. Workers, D1 and R2 each include free allowances and R2 has no egress fee; at this volume the expected cost is negligible, but **check your plan and the current pricing pages before creating the resources** — no pricing figure is asserted here. Idle resources keep existing, so run the cleanup procedure when testing is over.
