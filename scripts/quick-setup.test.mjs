// scripts/quick-setup.mjs: a hosted company set up from the website's draft with no conversation. The contract passes
// `company check`, everything lands in one commit, and anything wrong leaves the company exactly as it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { identityId, ownerTitle, packRules } from './quick-setup.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const CODE = 'ABCDEFGHJKMN';
const bundle = (over = {}) => ({
  version: 1, language: 'he', brief: 'חנות פרחים קטנה בחיפה. רוצים עזרה בהזמנות ובאינסטגרם.', owner: { gender: 'male' }, timezone: 'Asia/Jerusalem',
  draft: {
    summary: 'חנות פרחים קטנה בחיפה', naming_style: 'hebrew-short', manager: { name: 'נועם', gender: 'male', personality: 'calm-organized' },
    teams: [
      { key: 'orders', name: 'הזמנות', purpose: 'מענה להזמנות של לקוחות', symbol: 'receipt_long', needs_repo: false,
        lead: { name: 'שקד', gender: 'female', title: 'ראשת צוות הזמנות', personality: 'warm-patient', first_week: ['רשימת שאלות נפוצות'] } },
      { key: 'site', name: 'האתר', purpose: 'אתר החנות', symbol: 'web', needs_repo: true,
        lead: { name: 'Oren', gender: 'male', title: 'ראש צוות האתר', personality: 'practical-direct', first_week: [] } },
    ],
    rules: ['customer-data-private'],
  },
  ...over,
});
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });

/** A company from starter/ with its first commit, and the website's description applied the way `company claim` does. */
function company(b = bundle()) {
  const dir = mkdtempSync(join(tmpdir(), 'quick-'));
  for (const d of ['company', 'memory', 'examples']) cpSync(join(here, '..', 'starter', d), join(dir, d), { recursive: true });
  git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'init');
  const cache = join(dir, 'seed.json');
  writeFileSync(cache, JSON.stringify({ code_hash: createHash('sha256').update(CODE).digest('hex'), bundle: b }));
  const seed = spawnSync(process.execPath, [join(here, 'seed-apply.mjs'), '--company', dir, '--code', CODE, '--cache', cache], { encoding: 'utf8' });
  assert.equal(seed.status, 0, seed.stderr);
  return { dir, cache };
}
const run = (dir, cache) => new Promise((resolve) => execFile(process.execPath, [join(here, 'quick-setup.mjs'), '--company', dir, '--cache', cache, '--no-repos'],
  (e, stdout, stderr) => resolve({ status: e ? e.code : 0, stdout, stderr })));

test('quick setup: the whole company from the draft, `company check` passes, one commit, and a second run changes nothing', async () => {
  const { dir, cache } = company();
  try {
    const r = await run(dir, cache);
    assert.equal(r.status, 0, r.stderr);
    const org = parse(readFileSync(join(dir, 'company/org.yaml'), 'utf8'));
    assert.equal(org.setup, undefined);
    assert.equal(org.setup_brief, undefined);
    assert.equal(org.owner_name, 'בעל החברה');
    assert.equal(org.timezone, 'Asia/Jerusalem');
    assert.deepEqual(org.teams.map((t) => [t.id, t.kind, t.lead]), [['management', 'permanent', 'manager'], ['orders', 'permanent', 'orders-lead'], ['site', 'project', 'oren']]);
    assert.deepEqual(org.projects, [{ id: 'site', name: 'האתר', status: 'active', team: 'site' }]);
    const oren = org.identities.find((i) => i.id === 'oren');
    assert.deepEqual([oren.kind, oren.may_open, oren.memory_domain, oren.reports_to], ['project', ['task'], 'projects/site', 'manager']);
    assert.deepEqual(org.identities.find((i) => i.id === 'orders-lead').may_open, []);
    assert.match(readFileSync(join(dir, 'company/projects/site.md'), 'utf8'), /^repo: local\/site$/m);
    assert.match(readFileSync(join(dir, 'company/identities/orders-lead.md'), 'utf8'), /Never calls `open_team`/);
    const manager = readFileSync(join(dir, 'company/identities/manager.md'), 'utf8');
    assert.match(manager, /^# נועם · Company manager$/m);
    assert.doesNotMatch(manager, /Setting up the company/);
    const directives = readFileSync(join(dir, 'company/directives.md'), 'utf8');
    assert.deepEqual([...directives.matchAll(/^## (dir-\d+) · /gm)].map((m) => m[1]), ['dir-0002', 'dir-0003', 'dir-0004']);
    assert.match(readFileSync(join(dir, 'company/company.md'), 'utf8'), /\*\*The teams:\*\* הזמנות \(שקד\), האתר \(Oren\)/);
    assert.ok(!existsSync(join(dir, 'company/brief.txt')));
    const check = spawnSync(process.execPath, [join(here, 'check-contract.mjs'), dir], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout + check.stderr, /0 warning/);
    assert.equal(git(dir, 'status', '--porcelain').stdout, '');
    assert.match(git(dir, 'log', '-1', '--format=%s').stdout, /Set up the company/);
    const again = await run(dir, cache);
    assert.equal(again.status, 10);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('quick setup: only teams with no repository, an English draft, a woman owner', async () => {
  const b = bundle({ language: 'en', owner: { gender: 'female' } });
  b.draft.naming_style = 'english';
  b.draft.manager = { name: 'Olivia', gender: 'female', personality: 'calm-organized' };
  b.draft.teams = [{ key: 'social', name: 'Social', purpose: 'Posts and replies', symbol: 'campaign', needs_repo: false,
    lead: { name: 'Social', gender: 'male', title: 'Social lead', personality: 'curious-creative', first_week: [] } }];
  const { dir, cache } = company(b);
  try {
    const r = await run(dir, cache);
    assert.equal(r.status, 0, r.stderr);
    const org = parse(readFileSync(join(dir, 'company/org.yaml'), 'utf8'));
    assert.equal(org.owner_name, 'the owner');
    assert.deepEqual(org.projects, []);
    // A lead named like its team gets the team's id, not the team's own.
    assert.equal(org.teams.find((t) => t.id === 'social').lead, 'social-lead');
    assert.equal(spawnSync(process.execPath, [join(here, 'check-contract.mjs'), dir], { encoding: 'utf8' }).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('quick setup: no draft, or a company already set up, changes nothing', async () => {
  const { dir, cache } = company(bundle({ draft: undefined }));
  try {
    const before = readFileSync(join(dir, 'company/org.yaml'), 'utf8');
    const r = await run(dir, cache);
    assert.equal(r.status, 5, r.stderr);
    assert.equal(readFileSync(join(dir, 'company/org.yaml'), 'utf8'), before);
    assert.ok(existsSync(join(dir, 'company/brief.txt')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the pieces: the owner\'s title, the ids, the pack', () => {
  assert.equal(ownerTitle('he', 'female'), 'בעלת החברה');
  assert.equal(ownerTitle('en', 'male'), 'the owner');
  assert.equal(identityId('Noa', 'social', new Set()), 'noa');
  assert.equal(identityId('נועה', 'social', new Set()), 'social-lead');
  assert.equal(identityId('Noa', 'social', new Set(['noa'])), 'social-lead');
  const pack = packRules(readFileSync(join(here, '..', 'starter/examples/directives-pack.md'), 'utf8'));
  for (const k of ['ask-only-for', 'no-prod-data-delete', 'customer-data-private', 'verify-before-claiming', 'plain-language-exact-scope', 'no-tests-on-real-people', 'ai-disclosure']) {
    assert.ok(pack.get(k)?.rule, k);
  }
});
