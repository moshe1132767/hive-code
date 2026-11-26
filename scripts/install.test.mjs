// scripts/install.sh: what can run here without installing anything. The full run (an Ubuntu 24.04 container with
// systemd, up to the QR and a green verify-prod) is manual: the PR that changes the installer says how.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'install.sh');

test('install.sh parses', () => {
  execFileSync('bash', ['-n', script]);
});

test('a machine that misses a requirement stops at step 1 and writes nothing', () => {
  const home = mkdtempSync(join(tmpdir(), 'install-test-'));
  try {
    const r = spawnSync('bash', [script, '--accept-full-access'], {
      encoding: 'utf8', env: { ...process.env, HOME: home, INSTALL_MIN_MEM_GB: '100000', XDG_CONFIG_HOME: '' },
    });
    if (process.getuid?.() === 0) { assert.equal(r.status, 1); return; }
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /זיכרון: \d+GB, צריך 100000GB/);
    assert.doesNotMatch(r.stdout, /2\/8/);
    assert.deepEqual(readdirSync(home), []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('units set up by hand (hq-host: symlinks, or files without the mark) stop it at step 1, before any write', () => {
  const home = mkdtempSync(join(tmpdir(), 'install-test-'));
  try {
    const units = join(home, '.config', 'systemd', 'user');
    mkdirSync(units, { recursive: true });
    writeFileSync(join(home, 'hq.service'), '[Service]\n');
    symlinkSync(join(home, 'hq.service'), join(units, 'agent-company-hq.service'));
    writeFileSync(join(units, 'company-shift@.service'), '[Service]\n');
    const r = spawnSync('bash', [script, '--accept-full-access'], {
      encoding: 'utf8', env: { ...process.env, HOME: home, INSTALL_MIN_MEM_GB: '1', XDG_CONFIG_HOME: '' },
    });
    if (process.getuid?.() === 0) return;
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /agent-company-hq\.service קיים ולא נוצר על ידי ההתקנה/);
    assert.match(r.stderr, /company-shift@\.service קיים ולא נוצר על ידי ההתקנה/);
    assert.doesNotMatch(r.stdout, /2\/8/);
    assert.deepEqual(readdirSync(home).sort(), ['.config', 'hq.service']);
    assert.deepEqual(readdirSync(join(home, '.config')), ['systemd']);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('--help works without the script file (curl | bash)', () => {
  const r = spawnSync('bash', ['-s', '--', '--help'], { input: readFileSync(script), encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--address funnel\|tunnel\|domain\|local/);
});

test('an unknown flag is refused before anything runs', () => {
  const r = spawnSync('bash', [script, '--nope'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
});

test('--seed and --seed-url are options, and a bad code or address is refused before anything runs', () => {
  const help = spawnSync('bash', [script, '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /--seed CODE/);
  assert.match(help.stdout, /--seed-url URL/);
  const home = mkdtempSync(join(tmpdir(), 'install-seed-'));
  try {
    for (const args of [['--seed', 'ABC-123'], ['--seed', 'ABCD-EFGH-JKMO'], ['--seed', 'ABCD-EFGH-JKMN', '--seed-url', 'http://evil.example/x']]) {
      const r = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } });
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    }
    // A good code in any case and with or without dashes passes the check (the dry run stops before any step).
    const ok = spawnSync('bash', [script, '--dry-run', '--seed', 'abcd-efgh-jkmn', '--seed-url', 'https://site.example/api/seed'], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(readdirSync(home), []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('bootstrap.sh parses, answers --help, and its browser libraries name the t64 packages on Ubuntu 24.04', () => {
  const bootstrap = join(dirname(script), 'bootstrap.sh');
  execFileSync('bash', ['-n', bootstrap]);
  const r = spawnSync('bash', ['-s', '--', '--help'], { input: readFileSync(bootstrap), encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--user NAME/);
  const src = readFileSync(bootstrap, 'utf8');
  assert.match(src, /ubuntu:24\.04[^)]*\) echo 'libasound2t64 /);
  assert.match(src, /ubuntu:22\.04\) echo 'libasound2 /);
});

test('the pinned downloads carry full hashes', () => {
  const src = readFileSync(script, 'utf8');
  for (const a of ['amd64', 'arm64']) {
    assert.match(src, new RegExp(`CADDY_SHA512_${a}='[0-9a-f]{128}'`));
    assert.match(src, new RegExp(`CLOUDFLARED_SHA256_${a}='[0-9a-f]{64}'`));
  }
});

test('--from-tarball is an option', () => {
  const r = spawnSync('bash', [script, '--help'], { encoding: 'utf8' });
  assert.match(r.stdout, /--from-tarball FILE/);
});

test('release.sh parses and refuses a version that is not X.Y.Z', () => {
  const release = join(dirname(script), 'release.sh');
  execFileSync('bash', ['-n', release]);
  const r = spawnSync('bash', [release, 'v0.1'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /scripts\/release\.sh <X\.Y\.Z>/);
});

test('dry run prints exactly the app acknowledgement in both languages and writes nothing', () => {
  const home = mkdtempSync(join(tmpdir(), 'install-copy-'));
  try {
    for (const language of ['en', 'he']) {
      const arb = JSON.parse(readFileSync(join(dirname(script), `../packages/app/lib/l10n/app_${language}.arb`), 'utf8'));
      const r = spawnSync('bash', [script, '--dry-run', '--language', language], { encoding: 'utf8', env: { ...process.env, HOME: home } });
      assert.equal(r.status, 0, r.stderr);
      for (let i = 14; i <= 21; i++) if (i !== 16 && i !== 18) assert.ok(r.stdout.split('\n').includes(arb[`approvedCopy${i}`]), `copy ${language} ${i}`);
      assert.ok(r.stdout.split('\n').includes(arb.setupCommandAccess));
      assert.ok(r.stdout.split('\n').includes(arb.setupTokenAccess));
      assert.ok(r.stdout.split('\n').includes(arb.setupTermsBody));
      assert.match(r.stdout, /MIT/);
      assert.doesNotMatch(r.stdout, /telegram/i);
    }
    assert.deepEqual(readdirSync(home), []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
