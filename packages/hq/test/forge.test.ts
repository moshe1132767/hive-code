// A company with no GitHub (git.mode local, forge.ts): repos, PRs, the review gate, checks, merges and tickets in hq.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { git, makeEnv } from './helpers.ts';
import { CHECK_NAME, COMPANY_REPO, ForgeError, type CheckRunner } from '../src/forge.ts';
import { parseForgeUrl, prRef } from '../src/pr-url.ts';
import { buildSystemPrompt, taskSteps } from '../src/system-prompt.ts';
import { getIdentity } from '../src/org.ts';
import { recordedTaskPrs } from '../src/task-prs.ts';
import { prRepo } from '../src/awaiting.ts';

const run = promisify(execFile);
const FORGE_CLI = resolve(import.meta.dirname, '..', '..', '..', 'scripts', 'company-forge.mjs');
const approve = (sha: string) => `## Independent review\n\nreviewed: ${sha}\n\n**Decision: approve**\n`;
const changes = (sha: string) => `## Independent review\n\nreviewed: ${sha}\n\n**Decision: changes**\n\n- a finding\n`;

/** A local company: its forge and projects in the test dir, COMPANY_HOME a git repo with one commit. */
async function localEnv(o: { check?: CheckRunner; listen?: boolean } = {}) {
  const env = await makeEnv({ noStart: true, deps: o.check ? { forgeCheck: o.check } : {} });
  env.cfg.git.mode = 'local';
  env.cfg.git.forgeDir = join(env.dir, 'forge');
  env.cfg.git.projectsDir = join(env.dir, 'projects');
  env.cfg.auth.appUrl = 'https://acme.example/';
  writeFileSync(join(env.dir, '.gitignore'), 'state/\nclaude-home/\napp-release/\nforge/\nprojects/\n.worktrees/\n');
  git(env.dir, 'init', '-q', '-b', 'main');
  git(env.dir, 'add', '-A');
  git(env.dir, 'commit', '-qm', 'The company');
  await env.hq.start({ listen: o.listen ?? false, timers: false });
  return env;
}

/** A worker's change: a worktree on its own branch from origin/main, one commit, pushed. */
function change(checkout: string, branch: string, file: string, text: string): { wt: string; sha: string } {
  const wt = join(checkout, '.worktrees', branch);
  if (!existsSync(wt)) {
    git(checkout, 'fetch', '-q', 'origin', 'main');
    git(checkout, 'worktree', 'add', '-q', '-b', branch, wt, 'origin/main');
  }
  writeFileSync(join(wt, file), text);
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', `Change ${file}`);
  git(wt, 'push', '-q', '-u', 'origin', branch);
  return { wt, sha: git(wt, 'rev-parse', 'HEAD') };
}

test('a local company gets the contract\'s forge and a workspace, once; a GitHub company gets nothing', async () => {
  const env = await localEnv();
  try {
    const { hq, cfg } = env;
    assert.equal(git(env.dir, 'remote', 'get-url', 'origin'), join(cfg.git.forgeDir, 'company.git'));
    const ws = join(cfg.git.projectsDir, 'workspace');
    assert.equal(readFileSync(join(ws, 'README.md'), 'utf8').startsWith('# workspace'), true);
    assert.equal(git(ws, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.match(readFileSync(join(ws, '.git', 'info', 'exclude'), 'utf8'), /^\.worktrees\/$/m);
    await hq.forge.ensure();
    assert.deepEqual(hq.forge.repos().map((r) => r.repo), ['local/company', 'local/workspace']);
    // setup's commit in COMPANY_HOME goes up to the forge on the next start
    writeFileSync(join(cfg.companyDir, 'company.md'), '# The company\n');
    git(env.dir, 'add', '-A'); git(env.dir, 'commit', '-qm', 'Set up the company');
    assert.equal(await hq.forge.syncCompany(), 'pushed');
    assert.equal(git(join(cfg.git.forgeDir, 'company.git'), 'rev-parse', 'main'), git(env.dir, 'rev-parse', 'HEAD'));
  } finally { await env.cleanup(); }
  const gh = await makeEnv();
  try {
    assert.equal(gh.hq.forge.local, false);
    await assert.rejects(gh.hq.forge.request({ op: 'pr.list', repo: 'local/workspace' }), (e: ForgeError) => e.status === 409 && /GitHub/.test(e.message));
  } finally { await gh.cleanup(); }
});

test('a local PR merges only with an approve on its last commit, then as one squash commit, recorded like a GitHub merge', async () => {
  const env = await localEnv();
  try {
    const { hq, cfg } = env;
    hq.store.setToggle('scheduler', false);
    const ws = join(cfg.git.projectsDir, 'workspace');
    const { wt, sha } = change(ws, 'company-t1', 'plan.md', 'a plan\n');
    const made = await hq.forge.request({ op: 'pr.create', identity: 'eli', cwd: wt, title: 'A plan', body: 'Why it is needed' });
    assert.equal(made.number, 1);
    assert.match(String(made.url), /^https:\/\/acme\.example\/hq\/forge\/local\/workspace\/pull\/1\?k=[\w-]{22}$/);
    assert.deepEqual(prRef(made.url), { repo: 'local/workspace', number: 1 });
    assert.equal(prRepo(made.url), 'local/workspace');
    await assert.rejects(hq.forge.request({ op: 'pr.create', identity: 'eli', cwd: wt, title: 'Again' }), /already exists/);
    const view = (await hq.forge.request({ op: 'pr.view', cwd: wt })).pr as Record<string, any>;
    assert.equal(view.headRefOid, sha);
    mkdirSync(join(wt, 'deep', 'er'), { recursive: true });
    assert.equal(((await hq.forge.request({ op: 'pr.view', cwd: join(wt, 'deep', 'er') })).pr as Record<string, unknown>).number, 1, 'from a subdirectory too');
    assert.equal(view.state, 'OPEN');
    assert.deepEqual(view.files, [{ path: 'plan.md', additions: 1, deletions: 0 }]);
    assert.deepEqual(view.statusCheckRollup, [], 'no CI command in any charter: no check');
    assert.match(String((await hq.forge.request({ op: 'pr.diff', cwd: wt, ref: '1' })).diff), /^\+a plan$/m);
    // no review: refused, in the hooks' words
    await assert.rejects(hq.forge.request({ op: 'pr.merge', identity: 'eli', cwd: wt }), /no recorded approve on the latest commit/);
    // changes on this commit: refused, and says so
    await hq.forge.request({ op: 'pr.comment', identity: 'eli', cwd: wt, ref: '#1', body: changes(sha) });
    await assert.rejects(hq.forge.request({ op: 'pr.merge', identity: 'eli', cwd: wt }), /latest review on this commit is `changes`/);
    // an approve on an older commit does not carry over to new code
    const fixed = change(ws, 'company-t1', 'plan.md', 'a better plan\n');
    await hq.forge.request({ op: 'pr.comment', identity: 'eli', cwd: wt, body: approve(sha) });
    await assert.rejects(hq.forge.request({ op: 'pr.merge', identity: 'eli', cwd: wt }), new RegExp(`\`${fixed.sha.slice(0, 7)}\``));
    await hq.forge.request({ op: 'pr.comment', identity: 'eli', cwd: wt, body: approve(fixed.sha) });
    const merged = await hq.forge.request({ op: 'pr.merge', identity: 'eli', cwd: wt });
    assert.equal(merged.message, '✓ Squashed and merged pull request local/workspace#1 (A plan)');
    const bare = join(cfg.git.forgeDir, 'workspace.git');
    assert.equal(git(bare, 'rev-parse', 'main'), merged.sha);
    assert.equal(git(bare, 'log', '-1', '--format=%s', 'main'), 'A plan (#1)');
    assert.equal(git(bare, 'log', '-1', '--format=%an', 'main'), 'eli');
    assert.equal(git(bare, 'show', 'main:plan.md'), 'a better plan');
    assert.equal(git(bare, 'rev-list', '--count', 'main'), '2', 'one squash commit on top of the start');
    assert.equal(git(bare, 'branch', '--list', 'company-t1'), '', 'the branch is deleted');
    const after = (await hq.forge.request({ op: 'pr.view', repo: 'local/workspace', ref: '1' })).pr as Record<string, any>;
    assert.equal(after.state, 'MERGED');
    assert.equal(after.headRefOid, fixed.sha);
    assert.deepEqual(after.files.map((f: { path: string }) => f.path), ['plan.md']);
    const events = hq.store.db.prepare(`SELECT data FROM events WHERE type = 'pr.merged'`).all() as { data: string }[];
    assert.deepEqual(events.map((e) => JSON.parse(e.data)), [{ repo: 'local/workspace', number: 1, title: 'A plan', project: 'personal', by: 'eli' }].map((x) => ({ ...x, project: getIdentity(hq.store, 'eli')?.project ?? null })));
    await assert.rejects(hq.forge.request({ op: 'pr.merge', identity: 'eli', repo: 'local/workspace', ref: '1' }), /already merged/);
    // live.ts reads a local merge from git, not GitHub
    const live = await hq.forge.liveGit().pr('local/workspace', '1');
    assert.deepEqual(live, { merged: true, sha: merged.sha, files: ['plan.md'] });
    assert.equal(await hq.forge.liveGit().contains('local/workspace', String(merged.sha), String(merged.sha)), true);
  } finally { await env.cleanup(); }
});

test('the check is the charter\'s command on the PR\'s last commit: a failure blocks the merge, a pass lets it through', async () => {
  const env = await localEnv();
  try {
    const { hq, cfg } = env;
    const ws = join(cfg.git.projectsDir, 'workspace');
    writeFileSync(join(cfg.companyDir, 'projects', 'site.md'), `---
project: site
status: active
repo: local/workspace
checkouts:
  - { name: workspace, path: ${ws}, repo: local/workspace }
commands:
  install: "true"
  test: "test -f ok.txt"
---
`);
    assert.equal(hq.forge.ciCommand('local/workspace'), 'true && test -f ok.txt');
    const first = change(ws, 'company-t2', 'page.html', '<p>hi</p>\n');
    await hq.forge.request({ op: 'pr.create', identity: 'eli', cwd: first.wt, title: 'A page' });
    await hq.forge.request({ op: 'pr.comment', identity: 'eli', cwd: first.wt, body: approve(first.sha) });
    // the first merge starts the check and waits for it
    await assert.rejects(hq.forge.request({ op: 'pr.merge', identity: 'eli', cwd: first.wt }), /still running/);
    await hq.forge.idle();
    const failed = (await hq.forge.request({ op: 'pr.checks', cwd: first.wt })).check as Record<string, any>;
    assert.equal(failed.state, 'failure');
    assert.equal(failed.name, CHECK_NAME);
    const view = (await hq.forge.request({ op: 'pr.view', cwd: first.wt })).pr as Record<string, any>;
    assert.deepEqual(view.statusCheckRollup.map((c: Record<string, unknown>) => [c.name, c.status, c.conclusion]), [[CHECK_NAME, 'COMPLETED', 'FAILURE']]);
    await assert.rejects(hq.forge.request({ op: 'pr.merge', identity: 'eli', cwd: first.wt }), /failed on/);
    // the fix: a new commit, a new check, a new approve
    const second = change(ws, 'company-t2', 'ok.txt', 'ok\n');
    await hq.forge.request({ op: 'pr.comment', identity: 'eli', cwd: second.wt, body: approve(second.sha) });
    assert.equal(((await hq.forge.request({ op: 'pr.checks', cwd: second.wt })).check as Record<string, unknown>).state, 'pending');
    await hq.forge.idle();
    assert.equal(((await hq.forge.request({ op: 'pr.checks', cwd: second.wt })).check as Record<string, unknown>).state, 'success');
    const merged = await hq.forge.request({ op: 'pr.merge', identity: 'eli', cwd: second.wt });
    assert.equal(merged.merged, true);
    // `ci: none` in the charter: nothing to wait for
    writeFileSync(join(cfg.companyDir, 'projects', 'site.md'), readFileSync(join(cfg.companyDir, 'projects', 'site.md'), 'utf8').replace('status: active', 'status: active\nci: none'));
    assert.equal(hq.forge.ciCommand('local/workspace'), null);
  } finally { await env.cleanup(); }
});

test('a conflict with main is refused with the way out; the PR stays open', async () => {
  const env = await localEnv();
  try {
    const { hq, cfg } = env;
    const ws = join(cfg.git.projectsDir, 'workspace');
    const a = change(ws, 'company-a', 'README.md', '# one way\n');
    const b = change(ws, 'company-b', 'README.md', '# another way\n');
    for (const [x, title] of [[a, 'One'], [b, 'Another']] as const) {
      await hq.forge.request({ op: 'pr.create', identity: 'eli', cwd: x.wt, title });
      await hq.forge.request({ op: 'pr.comment', identity: 'eli', cwd: x.wt, body: approve(x.sha) });
    }
    await hq.forge.request({ op: 'pr.merge', identity: 'eli', cwd: a.wt });
    await assert.rejects(hq.forge.request({ op: 'pr.merge', identity: 'eli', cwd: b.wt }), /conflicts with main: rebase/);
    assert.equal(((await hq.forge.request({ op: 'pr.view', cwd: b.wt })).pr as Record<string, unknown>).state, 'OPEN');
    assert.equal(git(join(cfg.git.forgeDir, 'workspace.git'), 'worktree', 'list').split('\n').length, 1, 'no merge worktree is left behind');
  } finally { await env.cleanup(); }
});

test('a merged contract PR reaches COMPANY_HOME at once; its check is the contract check', async () => {
  const ran: string[] = [];
  const env = await localEnv({ check: async (command, cwd) => { ran.push(command); return { ok: existsSync(join(cwd, 'company', 'org.yaml')), output: 'checked' }; } });
  try {
    const { hq, cfg } = env;
    assert.match(String(hq.forge.ciCommand(COMPANY_REPO)), /check-contract\.mjs" --home "\$PWD"$/);
    const c = change(env.dir, 'contract-1', join('company', 'directives.md'), '# Directives\n');
    const made = await hq.forge.request({ op: 'pr.create', identity: 'yoav', cwd: c.wt, title: 'A directive' });
    assert.equal(parseForgeUrl(made.url)?.repo, COMPANY_REPO);
    await hq.forge.request({ op: 'pr.comment', identity: 'yoav', cwd: c.wt, body: approve(c.sha) });
    await hq.forge.request({ op: 'pr.checks', cwd: c.wt });
    await hq.forge.idle();
    await hq.forge.request({ op: 'pr.merge', identity: 'yoav', cwd: c.wt });
    assert.equal(ran.length, 1);
    assert.equal(readFileSync(join(cfg.companyDir, 'directives.md'), 'utf8'), '# Directives\n', 'COMPANY_HOME fast-forwarded');
    assert.equal(git(env.dir, 'rev-parse', 'HEAD'), git(join(cfg.git.forgeDir, 'company.git'), 'rev-parse', 'main'));
  } finally { await env.cleanup(); }
});

test('a PR made in a task\'s own shift is the task\'s; its link opens a read-only page only with its capability', async () => {
  const env = await localEnv();
  try {
    const { hq, cfg } = env;
    hq.store.setToggle('scheduler', false);
    const ws = join(cfg.git.projectsDir, 'workspace');
    writeFileSync(join(cfg.companyDir, 'projects', 'agent-company.md'), `---
project: agent-company
status: active
repo: local/workspace
checkouts:
  - { name: workspace, path: ${ws}, repo: local/workspace }
---
`);
    const { wt, sha } = change(ws, 'company-t9', 'notes.md', 'notes\n');
    const task = hq.scheduler.addTask({ title: 'Notes', project: 'agent-company', state: 'running', identity: 'eli' });
    hq.store.db.prepare(`INSERT INTO shifts(id, identity, shift_no, state, started_at, task_id) VALUES ('eli-9', 'eli', 9, 'live', 0, ?)`).run(task.id);
    hq.store.db.prepare('UPDATE tasks SET shift_id = ?, worktree = ? WHERE id = ?').run('eli-9', wt, task.id);
    const made = await hq.forge.request({ op: 'pr.create', identity: 'eli', shift: 'eli-9', cwd: wt, title: 'Notes for <the> owner', body: 'Body & more' });
    assert.deepEqual(recordedTaskPrs(hq.store, task.id), [made.url]);
    assert.equal(hq.scheduler.task(task.id)!.pr, '1');
    assert.equal(hq.awaiting.prUrl('local/workspace', '1'), made.url, 'the awaiting card links the same page');
    const k = new URL(String(made.url)).searchParams.get('k');
    const page = await hq.forge.page('local/workspace', 'pull', 1, k);
    assert.equal(page.status, 200);
    assert.match(page.html, /Notes for &lt;the&gt; owner/);
    assert.match(page.html, /Body &amp; more/);
    assert.match(page.html, /<span class="add">\+notes<\/span>/);
    assert.equal((await hq.forge.page('local/workspace', 'pull', 1, `${k!.slice(0, -1)}x`)).status, 404);
    assert.equal((await hq.forge.page('local/workspace', 'pull', 2, k)).status, 404, 'a capability is for one PR');
    assert.equal((await hq.forge.page('local/workspace', 'pull', 1, null)).status, 404);
    void sha;
  } finally { await env.cleanup(); }
});

test('tickets of a local repo are the forge\'s: open_ticket opens one, the night queue reads them', async () => {
  const env = await localEnv();
  try {
    const { hq } = env;
    const url = await hq.ingest.ticketer('local/workspace', 'Fix the menu', 'It is too long', ['bug']);
    assert.match(url, /\/hq\/forge\/local\/workspace\/issues\/1\?k=/);
    const open = hq.forge.issueList('local/workspace');
    assert.deepEqual(open.map((i) => [i.number, i.title, i.labels]), [[1, 'Fix the menu', ['bug']]]);
    // a PR after a ticket takes the next number, as on GitHub
    const ws = join(env.cfg.git.projectsDir, 'workspace');
    const { wt } = change(ws, 'company-t3', 'menu.md', 'short\n');
    assert.equal((await hq.forge.request({ op: 'pr.create', identity: 'eli', cwd: wt, title: 'Shorter menu' })).number, 2);
    hq.forge.issueClose('local/workspace', 1, 'eli');
    assert.deepEqual(hq.forge.issueList('local/workspace'), []);
  } finally { await env.cleanup(); }
});

test('a new local repo: bare in the forge, a checkout with main, listed; a taken name is refused', async () => {
  const env = await localEnv();
  try {
    const { hq, cfg } = env;
    const made = await hq.forge.request({ op: 'repo.create', name: 'website', description: 'The business site' });
    assert.equal(made.repo, 'local/website');
    assert.equal(git(join(cfg.git.projectsDir, 'website'), 'remote', 'get-url', 'origin'), join(cfg.git.forgeDir, 'website.git'));
    assert.deepEqual(hq.forge.repos().find((r) => r.repo === 'local/website'), { repo: 'local/website', description: 'The business site', checkout: join(cfg.git.projectsDir, 'website') });
    await assert.rejects(hq.forge.request({ op: 'repo.create', name: 'website' }), /already exists/);
    await assert.rejects(hq.forge.request({ op: 'repo.create', name: '../x' }), /invalid repo name/);
    await assert.rejects(hq.forge.request({ op: 'pr.list', cwd: mkdtempSync(join(tmpdir(), 'not-a-repo-')) }), /not inside a repository/);
  } finally { await env.cleanup(); }
});

test('company pr through hq.sock: create, comment, merge, with the shift\'s identity', async () => {
  const env = await localEnv({ listen: true });
  try {
    const { cfg } = env;
    const ws = join(cfg.git.projectsDir, 'workspace');
    const wt = join(ws, '.worktrees', 'company-t5');
    git(ws, 'worktree', 'add', '-q', '-b', 'company-t5', wt, 'origin/main');
    writeFileSync(join(wt, 'offer.md'), 'an offer\n');
    git(wt, 'add', '-A'); git(wt, 'commit', '-qm', 'Write the offer');
    const sha = git(wt, 'rev-parse', 'HEAD');
    const cli = (args: string[], input?: string) => {
      const p = run('node', [FORGE_CLI, ...args], { cwd: wt, env: { ...process.env, COMPANY_STATE_DIR: cfg.stateDir, COMPANY_IDENTITY: 'eli', COMPANY_SHIFT: '' } });
      if (input != null) p.child.stdin!.end(input);
      return p;
    };
    const created = await cli(['pr', 'create', '--title', 'The offer', '--body', 'Why']);
    assert.match(created.stdout.trim(), /\/hq\/forge\/local\/workspace\/pull\/1\?k=/);
    const json = JSON.parse((await cli(['pr', 'view', '--json', 'number,headRefOid,state'])).stdout);
    assert.deepEqual(json, { number: 1, headRefOid: sha, state: 'OPEN' });
    await assert.rejects(cli(['pr', 'merge', '1']), (e: { stderr: string; code: number }) => /no recorded approve/.test(e.stderr) && e.code === 1);
    await cli(['pr', 'comment', '1', '--body-file', '-'], approve(sha));
    const checks = await cli(['pr', 'checks', '1']);
    assert.match(checks.stdout, /no checks/);
    const merged = await cli(['pr', 'merge', '1', '--squash', '--delete-branch']);
    assert.match(merged.stdout, /^✓ Squashed and merged pull request local\/workspace#1 \(The offer\)\n✓ Deleted branch company-t5\n$/);
    assert.match((await cli(['pr', 'list', '--state', 'merged'])).stdout, /^#1\tThe offer\tcompany-t5\tMERGED$/m);
    assert.match((await cli(['repo', 'list'])).stdout, /^local\/workspace\t/m);
  } finally { await env.cleanup(); }
});

test('a local company\'s prompts say `company pr`, never `gh` or GitHub; a GitHub company\'s are as before', async () => {
  const env = await makeEnv();
  try {
    const eli = getIdentity(env.hq.store, 'eli')!;
    const local = buildSystemPrompt(env.cfg.companyDir, eli, 'yoav', undefined, 'local');
    assert.match(local, /This company's code: no GitHub/);
    assert.match(local, /company pr merge <n>/);
    const steps = taskSteps(null, env.cfg.companyDir, { git: 'local' }).join('\n');
    assert.match(steps, /Merge yourself: `company pr merge <n>`/);
    assert.match(steps, /A PR with `company pr create`/);
    assert.doesNotMatch(steps, /gh pr/);
    const github = taskSteps(null, env.cfg.companyDir).join('\n');
    assert.match(github, /Merge yourself: `gh pr merge --squash --delete-branch`/);
    assert.match(github, /A PR with `gh`/);
    assert.doesNotMatch(buildSystemPrompt(env.cfg.companyDir, eli, 'yoav'), /no GitHub/);
  } finally { await env.cleanup(); }
});

test('the rolling memory PR of a local company is a forge PR: opened once, more commits while open, reviewed like any other', async () => {
  const env = await localEnv();
  try {
    const { hq, cfg } = env;
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    hq.memoryFiles.run = async (cmd, args, cwd) => {
      assert.notEqual(cmd, 'gh', 'no gh in a company with no GitHub');
      return (await run(cmd, args, { cwd, env: gitEnv })).stdout.trim();
    };
    writeFileSync(join(env.dir, 'memory', 'lessons.md'), '# Lessons\n');
    git(env.dir, 'add', '-A'); git(env.dir, 'commit', '-qm', 'memory');
    assert.equal(await hq.forge.syncCompany(), 'pushed');
    const add = (id: string, text: string) => hq.ingest.op({ id, v: 1, ts: new Date().toISOString(), identity: 'eli', shift: 'eli-1', sessionId: null, op: 'remember',
      args: { scope: 'company', kind: 'lesson', text, file: 'memory/lessons.md' } });
    add('m:1', '- one');
    const url = await hq.memoryFiles.flush();
    assert.equal(parseForgeUrl(url)?.repo, COMPANY_REPO);
    const open = hq.forge.list(COMPANY_REPO, 'open');
    assert.deepEqual(open.map((p) => p.headRefName), ['company/memory-updates']);
    add('m:2', '- two');
    assert.equal(await hq.memoryFiles.flush(), url, 'the same PR while it is open');
    assert.equal(git(join(cfg.git.forgeDir, 'company.git'), 'show', 'company/memory-updates:memory/lessons.md'), '# Lessons\n- one\n- two');
    assert.equal(hq.forge.list(COMPANY_REPO, 'open').length, 1);
  } finally { await env.cleanup(); }
});
