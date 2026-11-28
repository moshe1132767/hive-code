// The hosted-room parts of the installer that run anywhere: flags, the hosted consent (the same words as the app's),
// the machine line, bootstrap.sh taking its installer from a release file, release-hosted.sh, and `company pair --json`.
// The full run (an LXD room: --prepare-only, a copy, then the hosted flags) is manual: the PR says how.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostedConsent } from './hosted-consent.mjs';

const dir = dirname(fileURLToPath(import.meta.url));
const script = join(dir, 'install.sh');
const arb = (l) => JSON.parse(readFileSync(join(dir, `../packages/app/lib/l10n/app_${l}.arb`), 'utf8'));

test('--help lists the hosted options', () => {
  const r = spawnSync('bash', [script, '--help'], { encoding: 'utf8' });
  for (const f of ['--address funnel|tunnel|domain|local|proxy', '--listen ADDR', '--trusted-proxy CIDR', '--hosted', '--claude-login terminal|app',
    '--git github|local', '--no-outside-check', '--prepare-only', '--spare']) assert.ok(r.stdout.includes(f), f);
});

test('a bad hosted option is refused before anything runs', () => {
  const home = mkdtempSync(join(tmpdir(), 'install-hosted-'));
  try {
    // A spare (a room made ahead of its owner) is hosted, and its description comes with `company claim`, never --seed.
    for (const args of [['--claude-login', 'web'], ['--git', 'svn'], ['--listen', 'example.com'], ['--trusted-proxy', '10.0.0.1'], ['--trusted-proxy', 'x/32'],
      ['--spare'], ['--hosted', '--spare', '--seed', 'ABCD-EFGH-JKMN']]) {
      const r = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } });
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    }
    assert.deepEqual(readdirSync(home), []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('the hosted dry run prints exactly the app\'s hosted consent in both languages, and no GitHub and no "your server"', () => {
  const home = mkdtempSync(join(tmpdir(), 'install-hosted-'));
  try {
    for (const language of ['en', 'he']) {
      const a = arb(language);
      const r = spawnSync('bash', [script, '--dry-run', '--hosted', '--language', language], { encoding: 'utf8', env: { ...process.env, HOME: home } });
      assert.equal(r.status, 0, r.stderr);
      const lines = r.stdout.split('\n');
      for (const k of ['approvedCopy14', 'hostedConsentIntro', 'hostedConsentCommands', 'hostedConsentClaude', 'approvedCopy19',
        'hostedConsentResponsible', 'approvedCopy21', 'hostedTermsBody']) assert.ok(lines.includes(a[k]), `${language} ${k}`);
      // The consent itself: between step 2's title and step 3 (the step list names GitHub for the self-installed company).
      const consent = r.stdout.slice(r.stdout.indexOf('2/8'), r.stdout.indexOf('3/8'));
      assert.doesNotMatch(consent, /GitHub/);
      assert.doesNotMatch(consent, /your server|בשרת ובחשבונות שלך/);
    }
    assert.deepEqual(readdirSync(home), []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('hosted-consent.mjs gives the website the installer\'s own words and version', () => {
  const c = hostedConsent();
  assert.equal(c.version, 'hosted-2026-11-28');
  assert.match(readFileSync(join(dir, '../packages/hq/src/onboarding.ts'), 'utf8'), /HOSTED_CONSENT_VERSION = 'hosted-2026-11-28'/);
  for (const l of ['en', 'he']) {
    const a = arb(l);
    assert.equal(c[l].intro, a.hostedConsentIntro);
    assert.deepEqual(c[l].items, [a.hostedConsentCommands, a.hostedConsentClaude, a.approvedCopy19]);
    assert.equal(c[l].accept, a.hostedConsentResponsible);
    assert.equal(c[l].terms, a.hostedTermsBody);
  }
  const out = JSON.parse(execFileSync('node', [join(dir, 'hosted-consent.mjs')], { encoding: 'utf8' }));
  assert.deepEqual(out, c);
});

test('a run that stops ends with HIVE_RESULT {"ok":false} on stdout, and --hosted asks for a small room\'s memory', () => {
  const home = mkdtempSync(join(tmpdir(), 'install-hosted-'));
  try {
    for (const [args, gb] of [[[], 16], [['--hosted'], 2], [['--prepare-only'], 2]]) {
      const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: '' };
      delete env.INSTALL_MIN_MEM_GB;
      const r = spawnSync('bash', [script, '--accept-full-access', ...args], { encoding: 'utf8', env });
      if (process.getuid?.() === 0) return;
      assert.equal(r.status, 1, r.stdout + r.stderr);
      const last = r.stdout.trim().split('\n').at(-1);
      assert.match(last, /^HIVE_RESULT \{"ok":false,"error":".+"\}$/);
      assert.equal(JSON.parse(last.slice('HIVE_RESULT '.length)).ok, false);
      // The memory line shows only on a machine under the minimum (this one may be large enough): then it names the right one.
      const mem = /זיכרון: \d+GB, צריך (\d+)GB/.exec(r.stderr);
      if (mem) assert.equal(Number(mem[1]), gb, args.join(' '));
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

function fakeRelease(installer) {
  const d = mkdtempSync(join(tmpdir(), 'release-'));
  const top = join(d, 'stage', 'agent-company-v9.9.9-hosted');
  mkdirSync(join(top, 'scripts'), { recursive: true });
  writeFileSync(join(top, 'scripts', 'install.sh'), installer);
  const tgz = join(d, 'agent-company-v9.9.9-hosted.tar.gz');
  execFileSync('tar', ['-czf', tgz, '-C', join(d, 'stage'), 'agent-company-v9.9.9-hosted'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const sum = createHash('sha256').update(readFileSync(tgz)).digest('hex');
  writeFileSync(join(d, 'SHA256SUMS'), `${sum}  agent-company-v9.9.9-hosted.tar.gz\n`);
  return { d, tgz };
}

test('bootstrap.sh runs the installer from the release file, with the release itself passed on', () => {
  if (process.getuid?.() === 0) return;
  const { d, tgz } = fakeRelease('echo "installer from the tarball:" "$@"\n');
  try {
    const r = spawnSync('bash', [join(dir, 'bootstrap.sh'), '--from-tarball', tgz, '--address', 'proxy', '--hosted'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /installer from the tarball: --address proxy --hosted --from-tarball \S+agent-company-v9\.9\.9-hosted\.tar\.gz/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('bootstrap.sh refuses a release file whose checksum does not match, with the machine line', () => {
  const { d, tgz } = fakeRelease('echo never\n');
  try {
    writeFileSync(join(d, 'SHA256SUMS'), `${'0'.repeat(64)}  agent-company-v9.9.9-hosted.tar.gz\n`);
    const r = spawnSync('bash', [join(dir, 'bootstrap.sh'), '--from-tarball', tgz], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.stdout, /never/);
    assert.match(r.stdout.trim().split('\n').at(-1), /^HIVE_RESULT \{"ok":false,"error":".*checksum/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('release-hosted.sh parses and refuses a version that is not X.Y.Z', () => {
  const release = join(dir, 'release-hosted.sh');
  execFileSync('bash', ['-n', release]);
  const r = spawnSync('bash', [release, 'v1'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /release-hosted\.sh <X\.Y\.Z>/);
});

test('company pair --json: one JSON line, its link carries &auto=1, and the token is never printed', async () => {
  const state = mkdtempSync(join(tmpdir(), 'pair-json-'));
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, method: req.method, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'ABCD-EFGH', expires_at: 1_800_000_000_000, link: 'https://acme.hive.example/pair?code=ABCD-EFGH' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    writeFileSync(join(state, 'hq.config.json'), JSON.stringify({ port: server.address().port }));
    writeFileSync(join(state, 'api-token'), 'secret-token\n');
    const child = spawn('node', [join(dir, 'company-client.mjs'), 'pair', '--json'], { env: { ...process.env, AGENT_COMPANY_STATE: state } });
    let out = '';
    child.stdout.on('data', (b) => { out += b; });
    const code = await new Promise((r) => child.on('exit', r));
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out), { code: 'ABCD-EFGH', link: 'https://acme.hive.example/pair?code=ABCD-EFGH&auto=1', expires_at: 1_800_000_000_000 });
    assert.equal(out.trim().split('\n').length, 1);
    assert.doesNotMatch(out, /secret-token/);
    assert.deepEqual(seen, [{ url: '/api/devices/pair', method: 'POST', auth: 'Bearer secret-token' }]);
  } finally { server.close(); rmSync(state, { recursive: true, force: true }); }
});
