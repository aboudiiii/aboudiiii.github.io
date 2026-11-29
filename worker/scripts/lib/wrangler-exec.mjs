// Runs the project-local wrangler (node_modules/wrangler/bin/wrangler.js) through the current Node binary.
// No shell and no npx: every argument reaches wrangler exactly as given (SQL, paths with spaces, quotes),
// which also avoids the Windows .cmd / cmd.exe argument re-parsing problems.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const LOCAL_WRANGLER = fileURLToPath(new URL('../../node_modules/wrangler/bin/wrangler.js', import.meta.url));

// WRANGLER_BIN may point to another wrangler.js (tests, custom installs); it is still run by node, never by a shell.
export function wranglerPath(env = process.env) {
  const p = env.WRANGLER_BIN || LOCAL_WRANGLER;
  if (!existsSync(p)) throw new Error('wrangler is not installed locally (' + p + '). Run "npm ci" in worker/ first.');
  return p;
}

// { cmd, args, shell:false } prefix for callers that spawn asynchronously (verify-r2-assets).
export function wranglerBin(env = process.env) {
  return { cmd: process.execPath, args: [wranglerPath(env)], shell: false };
}

export function runWrangler(args, opts = {}, spawn = spawnSync, env = process.env) {
  // caller options can tune encoding/limits, but can never switch the shell back on or replace the command
  const { shell: _s, windowsVerbatimArguments: _w, ...safe } = opts;
  let bin;
  try { bin = wranglerBin(env); } catch (e) { return { code: 1, out: e.message }; }
  const r = spawn(bin.cmd, [...bin.args, ...args], { encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true, ...safe, shell: false });
  const err = r.error ? `\nwrangler could not be started: ${r.error.message}` : '';
  const sig = r.signal ? `\nwrangler was terminated by signal ${r.signal}` : '';
  return { code: r.error || r.signal ? 1 : (r.status ?? 1), out: (r.stdout || '') + (r.stderr || '') + err + sig };
}
