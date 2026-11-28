// Setup in a company with no GitHub (git.mode local): no GitHub check, no repo picker; the workspace is the project.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { ORG_YAML, git, makeEnv } from './helpers.ts';
import { CONSENT_VERSION } from '../src/onboarding.ts';

async function setupEnv(mode: 'local' | 'github') {
  const asked: string[] = [];
  const env = await makeEnv({ noStart: true, org: `${ORG_YAML}\nsetup: pending\n`,
    deps: { setupCommand: async (file, args) => { asked.push(file); return /(^|\/)claude$/.test(file) ? '{"loggedIn":true}' : args[1] === 'user' ? 'owner' : '[]'; } } });
  if (mode === 'local') {
    env.cfg.git.mode = 'local';
    env.cfg.git.forgeDir = join(env.dir, 'forge');
    env.cfg.git.projectsDir = join(env.dir, 'projects');
    writeFileSync(join(env.dir, '.gitignore'), 'state/\nclaude-home/\napp-release/\nforge/\nprojects/\n');
    git(env.dir, 'init', '-q', '-b', 'main'); git(env.dir, 'add', '-A'); git(env.dir, 'commit', '-qm', 'The company');
  }
  await env.hq.start({ listen: true, timers: false });
  const code = env.hq.auth.createPairCode({ kind: 'admin' }).code;
  const phone = env.hq.auth.pair(code, 'Phone', 'test').token;
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${env.hq.port}${path}`, { method: body == null ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${phone}`, 'content-type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body) });
    return { status: r.status, value: await r.json() as Record<string, any> };
  };
  return { ...env, call, asked };
}

test('local: the app learns the mode, GitHub needs nothing, the workspace is chosen, and only Claude is checked', async () => {
  const env = await setupEnv('local');
  try {
    const { call, asked } = env;
    assert.equal((await call('/api/setup')).value.git_mode, 'local');
    assert.deepEqual((await call('/api/setup/check', { service: 'github' })).value, { service: 'github', connected: true, local: true });
    assert.equal(asked.includes('gh'), false, 'gh is never run');
    assert.deepEqual((await call('/api/setup/repos')).value.repos, [{ name: 'local/workspace', description: 'Where the teams keep their documents and their work' }]);
    assert.equal((await call('/api/consent', { accepted: true, version: CONSENT_VERSION, language: 'en' })).status, 200);
    assert.equal((await call('/api/setup/projects', { selected: ['owner/repo'] })).status, 400, 'no GitHub repos here');
    const started = await call('/api/setup/start', {});
    assert.equal(started.status, 200);
    assert.deepEqual(parse(readFileSync(join(env.cfg.companyDir, 'org.yaml'), 'utf8')).setup_repositories, ['local/workspace']);
    assert.deepEqual(asked.filter((f) => !/(^|\/)claude$/.test(f)), [], 'only Claude was checked');
    const first = env.hq.mailbox.get('first-company-setup')!;
    assert.match(first.body, /This company has no GitHub/);
    assert.match(first.body, /never mention GitHub to the owner/);
  } finally { await env.cleanup(); }
});

test('github: setup is exactly as before (GitHub checked, repos from gh, the plain first message)', async () => {
  const env = await setupEnv('github');
  try {
    const { call, asked } = env;
    assert.equal((await call('/api/setup')).value.git_mode, 'github');
    assert.deepEqual((await call('/api/setup/check', { service: 'github' })).value, { service: 'github', connected: true });
    assert.ok(asked.includes('gh'));
    await call('/api/consent', { accepted: true, version: CONSENT_VERSION, language: 'en' });
    assert.equal((await call('/api/setup/start', {})).status, 403, 'still needs projects chosen');
    assert.equal((await call('/api/setup/projects', { selected: ['owner/one'] })).status, 200);
    assert.equal((await call('/api/setup/start', {})).status, 200);
    assert.doesNotMatch(env.hq.mailbox.get('first-company-setup')!.body, /GitHub/);
  } finally { await env.cleanup(); }
});
