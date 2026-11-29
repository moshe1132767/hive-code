#!/usr/bin/env node
// `company claim`: a hosted room made ahead of its owner (install.sh --spare) becomes a customer's company, in seconds
// instead of a whole install. The hosting controller runs it inside the room when a customer presses the website's button.
//   company claim --seed CODE [--seed-url URL] --language en|he
// 1. The owner's consent from the website goes into hq as the app's own would: the hosted text and version, which the
//    website showed him before its button (scripts/hosted-consent.mjs). install.json keeps his language for a repair run.
// 2. The website's description, the way install.sh step 5 applies it (scripts/seed-apply.mjs --existing).
// 3. The whole company from the website's draft (scripts/quick-setup.mjs): teams, leads, charters and one commit, so the
//    owner only connects Claude and is in, with no setup conversation.
// 4. hq reads the contract again (POST /api/contract/reload), and starts Claude's sign-in in the background, so the
//    app's "Connect Claude" opens Claude's page in the tap itself.
// The last line is one JSON object for the controller: {ok, seed, quick}. `seed` is seed-apply's exit code: 0 applied,
// 10 already there; `quick` is quick-setup's: 0 set up, 10 already. Any other code leaves the company pending, and the
// manager then sets it up in the setup conversation, as before.
// Running it again is safe: a consent already there is not asked again, a description already there stays.
// The admin token stays in this room and is never printed.
import { spawnSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolveCompanyHome } from '../packages/shared/src/company-home.ts';

const here = dirname(fileURLToPath(import.meta.url));
const state = process.env.AGENT_COMPANY_STATE || join(homedir(), '.local/state/agent-company');
const conf = join(homedir(), '.config/agent-company');

const out = (o, code = 0) => { console.log(JSON.stringify(o)); process.exit(code); };

function args(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (['--seed', '--seed-url', '--language'].includes(k) && argv[i + 1] != null) a[k.slice(2)] = argv[++i];
    else out({ ok: false, error: `unknown argument ${k}` }, 2);
  }
  return a;
}

/** install.json (install.sh's record): his language, so a repair run records the consent in it, not the spare's. */
function remember(language) {
  const f = join(conf, 'install.json');
  let r;
  try { r = JSON.parse(readFileSync(f, 'utf8')); } catch { return; }
  r.consent_language = language;
  r.claimed_at = new Date().toISOString();
  writeFileSync(`${f}.tmp`, JSON.stringify(r, null, 2) + '\n', { mode: 0o600 });
  renameSync(`${f}.tmp`, f);
}

async function main() {
  const a = args(process.argv.slice(2));
  const code = String(a.seed ?? '').replace(/[\s-]/g, '').toUpperCase();
  if (!/^[0-9A-HJKMNP-TV-Z]{12}$/.test(code)) out({ ok: false, error: 'the code is 12 characters, for example ABCD-EFGH-JKMN' }, 2);
  if (!['en', 'he'].includes(a.language)) out({ ok: false, error: '--language en or he' }, 2);
  const url = a['seed-url'] || process.env.HIVE_SEED_URL || '';
  if (url && !/^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?(\/[A-Za-z0-9._~/-]*)?$/.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)(:[0-9]+)?(\/[A-Za-z0-9._~/-]*)?$/.test(url)) {
    out({ ok: false, error: '--seed-url: https only' }, 2);
  }

  let cfg = {};
  try { cfg = JSON.parse(readFileSync(join(state, 'hq.config.json'), 'utf8')); } catch { /* defaults */ }
  const token = readFileSync(join(state, 'api-token'), 'utf8').trim();
  const base = `http://127.0.0.1:${cfg.port || 7420}`;
  const hq = async (method, path, body) => {
    const r = await fetch(`${base}${path}`, { method, signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body) });
    const v = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status}${v.error ? ` ${v.error}` : ''}`);
    return v;
  };

  const setup = await hq('GET', '/api/setup');
  if (!setup.hosted) out({ ok: false, error: 'not a hosted company' }, 1);
  if (setup.started) out({ ok: false, error: 'the company is already set up' }, 1);
  if (!setup.consent) await hq('POST', '/api/consent', { accepted: true, version: setup.version, language: a.language });
  remember(a.language);

  // A second run, after a first one that set the company up: only what follows (hq reads the contract, Claude's sign-in).
  let seed = 10, quick = 10, note = '';
  if (setup.pending) {
    const company = resolveCompanyHome({ stateRoot: state });
    const cache = join(conf, 'seed.json');
    const r = spawnSync(process.execPath, [join(here, 'seed-apply.mjs'), '--company', company, '--code', code,
      ...(url ? ['--url', url] : []), '--cache', cache, '--existing'], { encoding: 'utf8', timeout: 60_000 });
    seed = r.status ?? -1;
    note = (seed === 0 ? r.stdout : r.stderr || r.stdout || '').trim().split('\n').pop()?.slice(0, 200) ?? '';
    // 3. The whole company from the website's draft (scripts/quick-setup.mjs): no setup conversation after Claude.
    if (seed === 0 || seed === 10) {
      const q = spawnSync(process.execPath, [join(here, 'quick-setup.mjs'), '--company', company, '--cache', cache], { encoding: 'utf8', timeout: 120_000 });
      quick = q.status ?? -1;
      note = (quick === 0 ? q.stdout : q.stderr || q.stdout || '').trim().split('\n').pop()?.slice(0, 200) ?? note;
    } else quick = 5;
  }
  await hq('POST', '/api/contract/reload', {});
  // Claude's sign-in, started now and not waited for: the app's "Connect Claude" has its link the moment it shows.
  const claude = await hq('POST', '/api/setup/check', { service: 'claude' }).catch(() => null);
  if (claude?.managed && !claude.connected && claude.account) {
    await hq('POST', `/api/accounts/${encodeURIComponent(claude.account)}/login`, { background: true }).catch(() => null);
  }
  out({ ok: true, seed, quick, note });
}

main().catch((e) => out({ ok: false, error: String(e?.message ?? e).slice(0, 300) }, 1));
