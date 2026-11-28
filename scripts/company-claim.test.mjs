// scripts/company-claim.mjs: a hosted room made ahead (install.sh --spare) takes its owner's consent and the website's
// description, and hq reads the contract again. Against a fake hq and a fake website, in a company copied from starter/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'company-claim.mjs');
const bundle = {
  version: 1, language: 'he', brief: 'מספרה קטנה בחיפה. רוצים עזרה בתורים ובפוסטים.', owner: { gender: 'female' }, timezone: 'Asia/Jerusalem',
  draft: { summary: 'מספרה בחיפה', naming_style: 'hebrew-short', manager: { name: 'נועם', gender: 'male', personality: 'calm-organized' },
    teams: [{ key: 'social', name: 'רשתות', purpose: 'פוסטים ותורים', symbol: 'campaign', needs_repo: false,
      lead: { name: 'שקד', gender: 'female', title: 'ראשת צוות רשתות', personality: 'warm-patient', first_week: ['שלושה פוסטים לאישור'] } }],
    rules: ['ask-only-for'] },
};

// A ready-made company chosen on the website: its id and its team's draft, nothing written beside it (the pack card).
const packBundle = {
  version: 1, language: 'he', pack: 'business-website', owner: { gender: 'male' }, timezone: 'Asia/Jerusalem',
  draft: { summary: 'אתר לעסק קטן', naming_style: 'hebrew-short', manager: { name: 'נועם', gender: 'male', personality: 'calm-organized' },
    teams: [{ key: 'website', name: 'האתר', purpose: 'בונה את האתר של העסק ומעלה אותו לאוויר', symbol: 'code', needs_repo: false,
      lead: { name: 'שקד', gender: 'female', title: 'ראשת צוות האתר', personality: 'practical-direct', first_week: [] } }],
    rules: ['ask-only-for'] },
};

async function serve(handler) {
  const server = createServer((req, res) => { let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => handler(req, res, body)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}
const json = (res, status, v) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };

/** A room: HOME with the state (api-token, hq.config.json) and install.json, a company from starter/, a fake hq. */
async function room({ setup = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'claim-'));
  const company = join(home, 'company');
  for (const d of ['company', 'memory', 'examples']) cpSync(join(here, '..', 'starter', d), join(company, d), { recursive: true });
  const calls = [];
  const s = { hosted: true, pending: true, started: false, consent: false, version: 'hosted-2026-11-28', ...setup };
  const hq = await serve((req, res, body) => {
    assert.equal(req.headers.authorization, 'Bearer admin-token-1');
    calls.push(`${req.method} ${req.url}${body ? ` ${body}` : ''}`);
    if (req.url === '/api/setup') return json(res, 200, s);
    if (req.url === '/api/consent') { s.consent = true; return json(res, 200, { consent: true }); }
    if (req.url === '/api/contract/reload') return json(res, 200, { reloaded: true });
    if (req.url === '/api/setup/check') return json(res, 200, { service: 'claude', connected: false, account: 'claude', managed: true });
    if (req.url === '/api/accounts/claude/login') { assert.deepEqual(JSON.parse(body), { background: true }); return json(res, 200, { started: true }); }
    json(res, 404, { error: 'not found' });
  });
  const state = join(home, '.local/state/agent-company');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'api-token'), 'admin-token-1\n');
  writeFileSync(join(state, 'hq.config.json'), JSON.stringify({ port: hq.port, companyHome: company }));
  mkdirSync(join(home, '.config/agent-company'), { recursive: true });
  writeFileSync(join(home, '.config/agent-company/install.json'), JSON.stringify({ hosted: '1', consent_version: 'hosted-2026-11-28', consent_language: 'en' }));
  const run = (args) => new Promise((resolve) => execFile(process.execPath, [script, ...args],
    { env: { ...process.env, HOME: home, AGENT_COMPANY_STATE: state, COMPANY_HOME: '' } },
    (e, stdout, stderr) => resolve({ status: e ? e.code : 0, last: JSON.parse(stdout.trim().split('\n').pop() || '{}'), stderr })));
  return { home, company, calls, run, close: async () => { await hq.close(); rmSync(home, { recursive: true, force: true }); } };
}

test('claim: the consent in his language, the description, then hq reads the contract again', async () => {
  const site = await serve((req, res, body) => { assert.deepEqual(JSON.parse(body), { code: 'ABCDEFGHJKMN' }); json(res, 200, bundle); });
  const r = await room();
  try {
    const out = await r.run(['--seed', 'abcd-efgh-jkmn', '--seed-url', `http://127.0.0.1:${site.port}/api/seed`, '--language', 'he']);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.last.ok, true);
    assert.equal(out.last.seed, 0, out.last.note);
    const consent = r.calls.find((c) => c.startsWith('POST /api/consent'));
    assert.deepEqual(JSON.parse(consent.slice('POST /api/consent '.length)), { accepted: true, version: 'hosted-2026-11-28', language: 'he' });
    const at = (p) => r.calls.findIndex((c) => c.startsWith(p));
    assert.ok(at('POST /api/consent') < at('POST /api/contract/reload'), 'the reload comes after the description');
    assert.equal(r.calls.at(-1), 'POST /api/accounts/claude/login {"background":true}', 'then Claude\'s sign-in starts');
    const org = parse(readFileSync(join(r.company, 'company/org.yaml'), 'utf8'));
    assert.equal(org.setup, 'pending');
    assert.equal(org.setup_brief, 'brief.txt');
    assert.equal(org.identities.find((i) => i.id === org.manager).name, 'נועם');
    assert.ok(existsSync(join(r.company, 'company/brief.txt')));
    const record = JSON.parse(readFileSync(join(r.home, '.config/agent-company/install.json'), 'utf8'));
    assert.equal(record.consent_language, 'he');
    assert.ok(record.claimed_at);
    // Again (a lost answer): no second consent, the description stays, and the website is not asked again.
    const again = await r.run(['--seed', 'ABCDEFGHJKMN', '--seed-url', `http://127.0.0.1:${site.port}/api/seed`, '--language', 'he']);
    assert.equal(again.last.ok, true);
    assert.equal(again.last.seed, 10);
    assert.equal(r.calls.filter((c) => c.startsWith('POST /api/consent')).length, 1);
  } finally { await r.close(); await site.close(); }
});

test('claim: a website that does not answer still records the consent and says so (seed 4); a bad call changes nothing', async () => {
  const r = await room();
  try {
    const out = await r.run(['--seed', 'ABCDEFGHJKMN', '--seed-url', 'http://127.0.0.1:9/api/seed', '--language', 'en']);
    assert.equal(out.last.ok, true);
    assert.equal(out.last.seed, 4);
    assert.ok(r.calls.some((c) => c.startsWith('POST /api/consent')));
    const before = r.calls.length;
    for (const args of [['--seed', 'short', '--language', 'en'], ['--seed', 'ABCDEFGHJKMN', '--language', 'de'], ['--seed', 'ABCDEFGHJKMN', '--language', 'en', '--seed-url', 'http://example.com/x']]) {
      const bad = await r.run(args);
      assert.equal(bad.status, 2, args.join(' '));
      assert.equal(bad.last.ok, false);
    }
    assert.equal(r.calls.length, before, 'refused before hq is asked');
  } finally { await r.close(); }
});

test('claim: a company already set up, or not hosted, is left alone', async () => {
  for (const setup of [{ started: true }, { pending: false }, { hosted: false }]) {
    const r = await room({ setup });
    try {
      const out = await r.run(['--seed', 'ABCDEFGHJKMN', '--language', 'en']);
      assert.equal(out.status, 1, JSON.stringify(setup));
      assert.equal(out.last.ok, false);
      assert.deepEqual(r.calls, ['GET /api/setup']);
    } finally { await r.close(); }
  }
});

test('claim: a ready-made company chosen on the website arrives too, in pack/ and out of git', async () => {
  const site = await serve((req, res) => json(res, 200, packBundle));
  const r = await room();
  try {
    execFileSync('git', ['init', '-q', r.company]); // a spare's company is a git repo, as install.sh makes it
    const out = await r.run(['--seed', 'ABCDEFGHJKMN', '--seed-url', `http://127.0.0.1:${site.port}/api/seed`, '--language', 'he']);
    assert.equal(out.last.ok, true, out.last.error);
    assert.equal(out.last.seed, 0, out.last.note);
    assert.match(out.last.note, /^ready-made company business-website, /);
    const org = parse(readFileSync(join(r.company, 'company/org.yaml'), 'utf8'));
    assert.equal(org.setup, 'pending');
    assert.equal(org.setup_pack, 'business-website');
    assert.ok(existsSync(join(r.company, 'pack/pack.yaml')));
    assert.ok(existsSync(join(r.company, 'pack/template/website/index.html')));
    const ignored = (p) => spawnSync('git', ['-C', r.company, 'check-ignore', '-q', p]).status === 0;
    assert.ok(ignored('pack/pack.yaml'), 'the ready-made company stays out of git');
    assert.ok(ignored('company/brief.txt'), 'and so does the description');
    const at = (p) => r.calls.findIndex((c) => c.startsWith(p));
    assert.ok(at('POST /api/contract/reload') > at('POST /api/consent'), 'hq reads the contract after the pack is in');
  } finally { await r.close(); await site.close(); }
});
