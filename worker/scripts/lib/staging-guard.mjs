// Safety rules for the isolated STAGING environment. Pure functions, no network.
// Staging must never share a Worker name, D1 database, R2 bucket, bot or secret with production.
import { readFileSync } from 'node:fs';

export const PROD_DB_NAME = 'hayali';
export const PROD_BUCKET = 'hayali-shop-files';
export const PROD_WORKER = 'hayali-reviews';
export const STAGING_ENV = 'staging';
export const PLACEHOLDER = /^REPLACE_WITH_/;

// ---- a small TOML reader: enough for wrangler.toml (tables, arrays of tables, strings, numbers, booleans, arrays, inline tables)
function parseValue(raw) {
  const v = raw.trim();
  if (/^"(?:[^"\\]|\\.)*"$/.test(v)) return v.slice(1, -1);
  if (/^'[^']*'$/.test(v)) return v.slice(1, -1);
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v.startsWith('[')) { const inner = v.slice(1, v.lastIndexOf(']')).trim(); return inner ? inner.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(parseValue) : []; }
  if (v.startsWith('{')) { const o = {}; const inner = v.slice(1, v.lastIndexOf('}')).trim(); if (inner) for (const part of inner.split(/,(?=(?:[^"[\]]*("[^"]*"|\[[^\]]*\]))*[^"[\]]*$)/).filter((x) => x && x.includes('='))) { const i = part.indexOf('='); o[part.slice(0, i).trim()] = parseValue(part.slice(i + 1)); } return o; }
  return v;
}
function stripComment(line) {
  let q = false;
  for (let i = 0; i < line.length; i++) { if (line[i] === '"') q = !q; else if (line[i] === '#' && !q) return line.slice(0, i); }
  return line;
}
export function parseToml(text) {
  const root = {};
  let cur = root;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    let m = /^\[\[([^\]]+)\]\]$/.exec(line);
    if (m) { const path = m[1].split('.').map((s) => s.trim()); let o = root; for (let i = 0; i < path.length - 1; i++) { o = o[path[i]] ??= {}; if (Array.isArray(o)) o = o[o.length - 1]; } const last = path[path.length - 1]; (o[last] ??= []).push({}); cur = o[last][o[last].length - 1]; continue; }
    m = /^\[([^\]]+)\]$/.exec(line);
    if (m) { cur = root; for (const k of m[1].split('.').map((s) => s.trim())) { cur = cur[k] ??= {}; if (Array.isArray(cur)) cur = cur[cur.length - 1]; } continue; }
    const i = line.indexOf('=');
    if (i > 0) cur[line.slice(0, i).trim()] = parseValue(line.slice(i + 1));
  }
  return root;
}

export function productionIdentity(cfg) {
  const d1 = (cfg.d1_databases || [])[0] || {};
  const r2 = (cfg.r2_buckets || [])[0] || {};
  return { worker: cfg.name, dbName: d1.database_name, dbId: d1.database_id, bucket: r2.bucket_name, readerUrl: cfg.vars?.SHOP_READER_URL, bot: cfg.vars?.SHOP_BOT_USERNAME };
}

const SECRET_NAMES = ['SHOP_TG_TOKEN', 'SHOP_TG_WEBHOOK_SECRET', 'SHOP_OWNER_ID', 'SHOP_PAYMENT_INSTRUCTIONS', 'TG_TOKEN', 'TG_CHANNEL', 'TG_OWNER_ID', 'TG_WEBHOOK_SECRET', 'BOT_API_KEY', 'RATE_SALT', 'BREVO_API_KEY', 'MAIL_FROM'];
// Secrets that must NEVER exist in the staging environment (they would reach real customers / the real channel).
export const FORBIDDEN_STAGING_SECRETS = ['TG_TOKEN', 'TG_CHANNEL', 'TG_OWNER_ID', 'TG_WEBHOOK_SECRET', 'BREVO_API_KEY', 'MAIL_FROM'];
export const REQUIRED_STAGING_SECRETS = ['SHOP_TG_TOKEN', 'SHOP_TG_WEBHOOK_SECRET', 'SHOP_OWNER_ID', 'SHOP_PAYMENT_INSTRUCTIONS', 'RATE_SALT', 'BOT_API_KEY'];

// Returns { errors, warnings, pending } - errors must be empty before anything is created or deployed.
export function checkStagingConfig(tomlText) {
  const errors = [], warnings = [], pending = [];
  const cfg = parseToml(tomlText);
  const prod = productionIdentity(cfg);
  const st = cfg.env?.[STAGING_ENV];
  if (!prod.worker || !prod.dbName || !prod.bucket) errors.push('production identity could not be read from the top-level configuration');
  if (!st) { errors.push('[env.staging] is missing'); return { errors, warnings, pending }; }
  const sd1 = st.d1_databases || [], sr2 = st.r2_buckets || [];
  const stId = productionIdentity({ ...st, d1_databases: sd1, r2_buckets: sr2 });

  // Worker
  if (!st.name) errors.push('staging Worker name is not set (it would inherit nothing and collide)');
  else { if (st.name === prod.worker) errors.push('staging Worker name equals the production Worker name'); if (!/staging/i.test(st.name)) errors.push('staging Worker name must contain "staging"'); }
  // Cloudflare account: staging is pinned to its own account so that credentials of another account cannot deploy it
  if (!st.account_id) errors.push('[env.staging] account_id is missing: pin staging to the dedicated staging Cloudflare account');
  else if (PLACEHOLDER.test(String(st.account_id))) pending.push('staging Cloudflare account is not created/pinned yet (account_id placeholder)');
  else {
    if (!/^[0-9a-f]{32}$/.test(String(st.account_id))) errors.push('staging account_id is not a 32-character account id');
    if (cfg.account_id && st.account_id === cfg.account_id) errors.push('staging account_id equals the production account_id');
    const prodAccount = process.env.HAYALI_PRODUCTION_ACCOUNT_ID;
    if (prodAccount && st.account_id === prodAccount) errors.push('staging account_id equals the production account id (HAYALI_PRODUCTION_ACCOUNT_ID)');
  }
  // D1
  if (sd1.length !== 1) errors.push('staging must declare exactly one D1 database');
  else {
    const d = sd1[0];
    if (d.binding !== 'DB') errors.push('staging D1 binding must be named DB (the code reads env.DB)');
    if (d.database_name === prod.dbName) errors.push('staging D1 database name equals production');
    if (!/staging/i.test(d.database_name || '')) errors.push('staging D1 database name must contain "staging"');
    if (d.database_id && d.database_id === prod.dbId) errors.push('staging D1 database_id equals the PRODUCTION database id');
    if (!d.database_id) errors.push('staging D1 database_id is missing');
    else if (PLACEHOLDER.test(d.database_id)) pending.push('staging D1 database is not created yet (database_id placeholder)');
    else if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(d.database_id)) errors.push('staging database_id is neither a placeholder nor a UUID');
  }
  // R2
  if (sr2.length !== 1) errors.push('staging must declare exactly one R2 bucket');
  else {
    const r = sr2[0];
    if (r.binding !== 'SHOP_FILES') errors.push('staging R2 binding must be named SHOP_FILES');
    if (r.bucket_name === prod.bucket) errors.push('staging R2 bucket equals the production bucket');
    if (!/staging/i.test(r.bucket_name || '')) errors.push('staging R2 bucket name must contain "staging"');
  }
  // vars
  const v = st.vars || {};
  const prodSub = String(prod.readerUrl || '').replace(/^https:\/\/[^.]+\./, ''); // the production account's workers.dev subdomain
  if (!v.SHOP_READER_URL) errors.push('staging SHOP_READER_URL is missing');
  else if (PLACEHOLDER.test(String(v.SHOP_READER_URL))) pending.push('staging Worker URL is not known yet (SHOP_READER_URL placeholder; set it once the staging account and its workers.dev subdomain exist)');
  else {
    if (prodSub && String(v.SHOP_READER_URL).endsWith('.' + prodSub)) errors.push('staging SHOP_READER_URL lives under the PRODUCTION account workers.dev subdomain: staging must use a separate Cloudflare account');
    if (v.SHOP_READER_URL === prod.readerUrl) errors.push('staging SHOP_READER_URL equals the production reader URL');
    if (!/^https:\/\/[a-z0-9.-]+$/.test(v.SHOP_READER_URL)) errors.push('staging SHOP_READER_URL must be an https origin without path');
    if (!/staging/i.test(v.SHOP_READER_URL)) errors.push('staging SHOP_READER_URL must point at the staging Worker');
  }
  if (!v.SHOP_BOT_USERNAME) errors.push('staging SHOP_BOT_USERNAME is missing');
  else if (v.SHOP_BOT_USERNAME === prod.bot) errors.push('staging SHOP_BOT_USERNAME equals the production bot');
  else if (PLACEHOLDER.test(v.SHOP_BOT_USERNAME)) pending.push('staging test bot username is not set');
  if (/aboudiiii\.github\.io/.test(String(v.ALLOWED_ORIGINS || ''))) errors.push('staging ALLOWED_ORIGINS must not allow the production website origin');
  if (String(v.SITE_URL || '') === 'https://aboudiiii.github.io') errors.push('staging SITE_URL points at the production site');
  if (v.STAGING !== 'true') errors.push('staging var STAGING must be "true"');
  // no secret values in the file, in any section
  for (const n of SECRET_NAMES) if (v[n] !== undefined && !PLACEHOLDER.test(String(v[n]))) errors.push(`${n} must be a secret (wrangler secret put), never a var in wrangler.toml`);
  // schedules: staging must never run the channel/report crons
  const crons = st.triggers?.crons;
  if (crons === undefined) errors.push('[env.staging.triggers] crons must be declared explicitly (empty) so no schedule runs in staging');
  else if (!Array.isArray(crons) || crons.length) errors.push('staging must not have cron triggers');
  // nothing else may leak from production
  for (const key of ['routes', 'route', 'kv_namespaces', 'durable_objects', 'services', 'queues']) if (st[key] !== undefined && JSON.stringify(st[key]) === JSON.stringify(cfg[key])) errors.push(`staging reuses production ${key}`);
  if (prod.dbId && JSON.stringify(st).includes(prod.dbId)) errors.push('the production database id appears inside the staging configuration');
  return { errors, warnings, pending, prod: { worker: prod.worker, dbName: prod.dbName, bucket: prod.bucket }, staging: { worker: st.name, dbName: sd1[0]?.database_name, bucket: sr2[0]?.bucket_name } };
}

// ---- guards used by every staging script before it touches a resource
export function assertStagingBucket(name, prod = {}) {
  const n = String(name || '');
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/.test(n)) throw new Error('refused: invalid bucket name');
  if (n === PROD_BUCKET || n === prod.bucket) throw new Error('refused: that is the PRODUCTION bucket');
  if (!/staging/.test(n)) throw new Error('refused: a staging bucket name must contain "staging"');
  return n;
}
export function assertStagingDatabase(name, prod = {}) {
  const n = String(name || '');
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/.test(n)) throw new Error('refused: invalid database name');
  if (n === PROD_DB_NAME || n === prod.dbName) throw new Error('refused: that is the PRODUCTION database');
  if (!/staging/.test(n)) throw new Error('refused: a staging database name must contain "staging"');
  return n;
}
export function assertStagingWorker(name, prod = {}) {
  const n = String(name || '');
  if (n === PROD_WORKER || n === prod.worker) throw new Error('refused: that is the PRODUCTION Worker');
  if (!/staging/.test(n)) throw new Error('refused: a staging Worker name must contain "staging"');
  return n;
}
// Refuses a command line that mentions a production resource name or id as a whole argument or inside --flag=value.
export function rejectProductionArgs(argv, prodIds = []) {
  const bad = new Set([PROD_DB_NAME, PROD_BUCKET, PROD_WORKER, ...prodIds.filter(Boolean)]);
  for (const a of argv.map(String)) {
    const parts = [a, ...(a.includes('=') ? [a.split('=').slice(1).join('=')] : []), ...a.split('/')];
    for (const p of parts) if (bad.has(p)) throw new Error('refused: a production resource name/id appears in a staging command: ' + (p.length > 12 ? p.slice(0, 6) + '...' : p));
  }
  return true;
}
export function loadConfig(path) { return readFileSync(path, 'utf8'); }
