// A hosted company (install.sh --address proxy --hosted --claude-login app): one managed Claude account, open until its
// first sign-in, connected from the app's setup; the hosted consent; the website's first entry straight into the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeEnv, ORG_YAML, until } from './helpers.ts';
import { openExpect, type LoginProcess, type Profile } from '../src/accounts.ts';
import { CONSENT_VERSION, HOSTED_CONSENT_VERSION, consentVersion } from '../src/onboarding.ts';
import { pairPage } from '../src/pairing.ts';
import { memPsiSome10 } from '../src/proc.ts';
import type { IncomingMessage } from 'node:http';

const CUSTOMER: Profile = { email: 'dana@example.com', accountUuid: 'uuid-dana', org: 'Dana', plan: 'default_claude_max_5x' };
const OTHER: Profile = { email: 'someone@example.com', accountUuid: 'uuid-other', org: 'Other', plan: 'default_claude_pro' };

/** The one thing that touches real Claude, `claude auth login` and the profile, as fakes; the pasted code signs in as `next`. */
function fakes() {
  const profiles = new Map<string | null, Profile>();
  const logins: { dir: string; codes: string[] }[] = [];
  let next = CUSTOMER;
  const deps = {
    profile: async (dir: string | null) => { const p = profiles.get(dir); if (!p) throw new Error('no credentials'); return p; },
    usage: async () => ({ fiveHour: 0, sevenDay: 0, resetsAt: {}, raw: null }),
    login: (dir: string): LoginProcess => {
      let exit!: (c: number) => void;
      const done = new Promise<number | null>((r) => { exit = r; });
      const rec = { dir, codes: [] as string[] };
      logins.push(rec);
      return { url: Promise.resolve(`https://claude.com/cai/oauth/authorize?code=true&state=s${logins.length}`), done,
        submit: (code) => { rec.codes.push(code); profiles.set(dir, next); exit(0); }, kill: () => exit(143) };
    },
  };
  return { deps, logins, setNext: (p: Profile) => { next = p; } };
}

const HOSTED_ACCOUNTS = [{ name: 'claude', label: 'Claude', expect: '', managed: true }];

async function hostedEnv(f = fakes()) {
  const env = await makeEnv({ noStart: true, org: `${ORG_YAML}\nsetup: pending\n`,
    cfg: { hosted: true, claudeHome: mkdtempSync(join(tmpdir(), 'claude-home-')), accounts: HOSTED_ACCOUNTS },
    deps: { accounts: f.deps, setupCommand: async (_file: string, args: string[]) => args[1] === 'user' ? 'owner' : '[]' } });
  await env.hq.start({ listen: true, timers: false });
  const token = readFileSync(join(env.cfg.stateDir, 'api-token'), 'utf8').trim();
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${env.hq.port}${path}`, { method: body == null ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body) });
    return { status: r.status, value: await r.json() as Record<string, any> };
  };
  return { ...env, f, call };
}

test('open expect: empty or *, never an email or its local part', () => {
  assert.equal(openExpect(''), true);
  assert.equal(openExpect(' * '), true);
  assert.equal(openExpect('hive-owner'), false);
});

test('hosted: the hosted consent version, and the old one is refused there', async () => {
  const env = await hostedEnv();
  try {
    assert.equal(consentVersion(env.cfg), HOSTED_CONSENT_VERSION);
    assert.equal(consentVersion({ hosted: false }), CONSENT_VERSION);
    const setup = (await env.call('/api/setup')).value;
    assert.equal(setup.hosted, true);
    assert.equal(setup.version, HOSTED_CONSENT_VERSION);
    assert.equal((await env.call('/api/consent', { accepted: true, version: CONSENT_VERSION, language: 'he' })).status, 400);
    assert.equal((await env.call('/api/consent', { accepted: true, version: HOSTED_CONSENT_VERSION, language: 'he' })).status, 200);
    assert.equal((await env.call('/api/setup')).value.consent, true);
  } finally { await env.cleanup(); }
});

test('hosted: Claude is the managed account; "Connect Claude" gets the link back, the code completes it, the first sign-in binds it', async () => {
  const env = await hostedEnv();
  try {
    const before = (await env.call('/api/setup/check', { service: 'claude' })).value;
    assert.deepEqual(before, { service: 'claude', connected: false, account: 'claude', managed: true });
    // The setup does not start before Claude is connected (GitHub is the other check, answered by the fake runner).
    await env.call('/api/consent', { accepted: true, version: HOSTED_CONSENT_VERSION, language: 'en' });
    await env.call('/api/setup/projects', { selected: ['owner/workspace'] });
    assert.equal((await env.call('/api/setup/start', {})).status, 409);

    const login = (await env.call('/api/accounts/claude/login', {})).value;
    assert.match(login.url, /^https:\/\/claude\.com\/cai\/oauth\/authorize/);
    assert.match(login.askId, /^account-login-claude-/);
    // Asking again while one waits gives the same sign-in, not a second process.
    assert.deepEqual((await env.call('/api/accounts/claude/login', {})).value, login);
    assert.equal(env.f.logins.length, 1);
    const ask = env.hq.mailbox.getAsk(login.askId)!;
    assert.match(ask.question, /מתחברים לחשבון Claude שלך/);
    assert.doesNotMatch(ask.question, /חלון פרטי/);

    assert.equal((await env.call(`/api/asks/${login.askId}/answer`, { answer: ' dana-code ', by: 'owner' })).status, 200);
    await until(() => env.hq.accounts.get('claude')!.health === 'ok', 2000, 'verified');
    assert.deepEqual(env.f.logins[0]!.codes, ['dana-code']);
    assert.equal(env.hq.accounts.boundTo('claude'), CUSTOMER.email);
    const after = (await env.call('/api/setup/check', { service: 'claude' })).value;
    assert.deepEqual(after, { service: 'claude', connected: true, account: 'claude', managed: true });
    assert.equal((await env.call('/api/setup/start', {})).status, 200);
  } finally { await env.cleanup(); }
});

test('hosted: a later sign-in as another Claude account is refused, unless the login was started to switch', async () => {
  const env = await hostedEnv();
  try {
    const first = (await env.call('/api/accounts/claude/login', {})).value;
    await env.call(`/api/asks/${first.askId}/answer`, { answer: 'c1', by: 'owner' });
    await until(() => env.hq.accounts.get('claude')!.health === 'ok', 2000, 'first');

    env.f.setNext(OTHER);
    const again = (await env.call('/api/accounts/claude/login', {})).value;
    assert.match(env.hq.mailbox.getAsk(again.askId)!.question, /dana@example\.com/, 'it says which account to sign in to');
    await env.call(`/api/asks/${again.askId}/answer`, { answer: 'c2', by: 'owner' });
    await until(() => env.hq.accounts.get('claude')!.health === 'wrong_account', 2000, 'wrong');
    assert.match(env.hq.accounts.get('claude')!.note!, /מחוברת ל-dana@example\.com/);
    assert.equal(env.hq.accounts.boundTo('claude'), CUSTOMER.email);

    // The retry hq opened on its own, then a switch: the new account becomes the company's.
    await until(() => env.hq.accounts.view().accounts[0]!.login_pending, 2000, 'retry offered');
    env.hq.accounts.cancelLogin('claude', 'test');
    const sw = (await env.call('/api/accounts/claude/login', { rebind: true })).value;
    await env.call(`/api/asks/${sw.askId}/answer`, { answer: 'c3', by: 'owner' });
    await until(() => env.hq.accounts.get('claude')!.health === 'ok', 2000, 'switched');
    assert.equal(env.hq.accounts.boundTo('claude'), OTHER.email);
  } finally { await env.cleanup(); }
});

test('auto pairing: /pair?…&auto=1 sends the browser straight into the web app, which redeems the code', () => {
  const req = { headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64)' } } as unknown as IncomingMessage;
  const r = pairPage(req, new URL('https://acme.hive.example/pair?code=abcd-efgh&auto=1'), 'https://acme.hive.example');
  assert.equal(r.status, 302);
  assert.equal(r.location, 'https://acme.hive.example?pair=ABCD-EFGH&auto=1');
  // Without auto the page is the usual one, and a bad code never redirects.
  assert.equal(pairPage(req, new URL('https://acme.hive.example/pair?code=abcd-efgh'), 'https://acme.hive.example').status, 200);
  assert.equal(pairPage(req, new URL('https://acme.hive.example/pair?code=%3Cx%3E&auto=1'), 'https://acme.hive.example').status, 400);
});

test('memory pressure in a container: its own cgroup first, the host-wide file only when that is missing', () => {
  const files: Record<string, string> = {
    '/sys/fs/cgroup/memory.pressure': 'some avg10=12.50 avg60=1 avg300=0 total=1\nfull avg10=0 avg60=0 avg300=0 total=0\n',
    '/proc/pressure/memory': 'some avg10=0.10 avg60=0 avg300=0 total=1\n',
  };
  const read = (p: string) => { const t = files[p]; if (t == null) throw new Error('ENOENT'); return t; };
  assert.equal(memPsiSome10(read, true), 12.5);
  assert.equal(memPsiSome10(read, false), 0.1, 'a host reads /proc');
  delete files['/sys/fs/cgroup/memory.pressure'];
  assert.equal(memPsiSome10(read, true), 0.1);
});
