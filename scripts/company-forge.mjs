#!/usr/bin/env node
// `company pr|issue|repo`: the PR tool of a company with no GitHub (hq.config.json git.mode = local). Same steps and
// flags as `gh pr`; hq keeps the PRs, reviews, checks and tickets (packages/hq/src/forge.ts). This only talks to hq over
// its socket (<state>/hq.sock: filesystem permissions are the auth), as the shift's identity (COMPANY_IDENTITY/SHIFT).
//
//   company pr create [--title T] [--body B | --body-file F|-] [--base main]   pushes the branch, prints the PR's link
//   company pr view [<n>|<branch>|<link>] [--json f1,f2] [--jq EXPR] [--comments]
//   company pr diff [<n>] [--name-only]
//   company pr comment [<n>] (--body B | --body-file F|-)
//   company pr checks [<n>] [--watch] [--interval S] [--rerun] [--json name,state]   exit 0 green or none, 1 failed, 8 running
//   company pr merge [<n>]          squash onto main and delete the branch; refused without approve + green check
//   company pr list [--state open|merged|closed|all] [--json f1,f2]
//   company pr close [<n>]
//   company issue create --title T [--body B | --body-file F|-] [--label L]… | list [--state S] | view <n> | close <n>
//   company repo create <name> [--description D] | list
//   -R, --repo local/<name>         another repo than the one of the current directory
import { request } from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const state = process.env.COMPANY_STATE_DIR || process.env.AGENT_COMPANY_STATE || join(homedir(), '.local/state/agent-company');
const socketPath = join(state, 'hq.sock');

class Usage extends Error {}

/** --flag value, --flag=value, -f value; `bool` flags take no value. Positionals in order. */
function parse(argv, bool = []) {
  const flags = {}; const pos = [];
  const alias = { t: 'title', b: 'body', F: 'body-file', B: 'base', R: 'repo', H: 'head', l: 'label', s: 'state', d: 'description', L: 'limit', q: 'jq' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    const m = /^--([a-z][a-z-]*)(?:=(.*))?$/.exec(a) ?? (/^-([A-Za-z])$/.test(a) ? [a, alias[a[1]] ?? a[1], undefined] : null);
    if (!m) { pos.push(a); continue; }
    const name = alias[m[1]] ?? m[1];
    if (bool.includes(name)) { flags[name] = true; continue; }
    const v = m[2] ?? argv[++i];
    if (v === undefined) throw new Usage(`--${name} needs a value`);
    if (name === 'label') (flags.label ??= []).push(v); else flags[name] = v;
  }
  return { flags, pos };
}

function forge(op, args) {
  const body = Buffer.from(JSON.stringify({
    op, identity: process.env.COMPANY_IDENTITY || '', shift: process.env.COMPANY_SHIFT || '', cwd: process.cwd(), ...args,
  }));
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/v1/forge', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': body.length } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let v; try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { v = { ok: false, error: 'hq answered something unreadable' }; }
        if (res.statusCode === 200 && v.ok !== false) resolve(v); else reject(new Error(v.error || `hq answered ${res.statusCode}`));
      });
    });
    req.setTimeout(10 * 60_000, () => req.destroy(new Error('hq did not answer in time')));
    req.on('error', (e) => reject(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? new Error(`hq is not running (no ${socketPath})`) : e));
    req.end(body);
  });
}

const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const repoArg = (flags) => (flags.repo ? { repo: String(flags.repo) } : {});
/** --body, or --body-file (`-` = stdin). */
function bodyOf(flags) {
  if (flags['body-file'] != null) return flags['body-file'] === '-' ? readFileSync(0, 'utf8') : readFileSync(String(flags['body-file']), 'utf8');
  return flags.body != null ? String(flags.body) : undefined;
}
/** `--json a,b` keeps those fields; `--jq` filters through jq, as gh does. */
function printJson(value, flags) {
  const fields = typeof flags.json === 'string' ? flags.json.split(',').map((f) => f.trim()).filter(Boolean) : null;
  const pick = (o) => (fields ? Object.fromEntries(fields.map((f) => [f, o[f] ?? null])) : o);
  const out = Array.isArray(value) ? value.map(pick) : pick(value);
  const text = JSON.stringify(out, null, process.stdout.isTTY && !flags.jq ? 2 : 0);
  if (!flags.jq) { console.log(text); return; }
  const r = spawnSync('jq', ['-r', String(flags.jq)], { input: text, encoding: 'utf8' });
  if (r.error) throw new Error('--jq needs jq on PATH: drop --jq and read the JSON, or pipe it to node');
  process.stdout.write(r.stdout); process.stderr.write(r.stderr);
  if (r.status) process.exitCode = r.status;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pr(sub, argv) {
  const { flags, pos } = parse(argv, ['watch', 'comments', 'name-only', 'squash', 'delete-branch', 'fill', 'draft', 'rerun', 'web', 'patch', 'color', 'fail-fast', 'required', 'merge', 'rebase', 'yes']);
  const ref = pos[0];
  switch (sub) {
    case 'create': {
      const branch = flags.head ? String(flags.head) : git('symbolic-ref', '--quiet', '--short', 'HEAD');
      const title = flags.title != null ? String(flags.title) : git('log', '-1', '--format=%s');
      const body = bodyOf(flags) ?? (flags.title == null ? git('log', '-1', '--format=%b') : '');
      // The branch reaches the forge first: the PR is what is there, as on GitHub.
      const push = spawnSync('git', ['push', '--quiet', '-u', 'origin', branch], { stdio: ['ignore', 'inherit', 'inherit'] });
      if (push.status !== 0) throw new Error(`git push -u origin ${branch} failed`);
      const v = await forge('pr.create', { ...repoArg(flags), branch, title, body, base: flags.base });
      console.log(v.url);
      return;
    }
    case 'view': {
      const { pr: p } = await forge('pr.view', { ...repoArg(flags), ref });
      if (flags.json || flags.jq) return printJson(p, flags);
      const check = p.statusCheckRollup?.[0];
      console.log(`${p.title} #${p.number}\n${p.state} · ${p.author.login} wants to merge ${p.headRefName} into ${p.baseRefName} · ${p.changedFiles} files (+${p.additions} -${p.deletions})`
        + `${check ? ` · check: ${(check.conclusion ?? check.status).toLowerCase()}` : ''}\n${p.url}\n`);
      if (p.body) console.log(`${p.body}\n`);
      if (flags.comments) for (const c of p.comments) console.log(`--- ${c.author.login} · ${c.createdAt}\n${c.body}\n`);
      else if (p.comments.length) console.log(`${p.comments.length} comment(s): --comments to read them`);
      return;
    }
    case 'diff': { const v = await forge('pr.diff', { ...repoArg(flags), ref, nameOnly: flags['name-only'] === true }); process.stdout.write(v.diff); return; }
    case 'comment': {
      const body = bodyOf(flags);
      if (!body?.trim()) throw new Usage('company pr comment needs --body or --body-file (- for stdin)');
      const v = await forge('pr.comment', { ...repoArg(flags), ref, body });
      console.log(v.url);
      return;
    }
    case 'checks': {
      const interval = Math.max(2, Number(flags.interval ?? 10)) * 1000;
      let v = await forge('pr.checks', { ...repoArg(flags), ref, rerun: flags.rerun === true });
      while (flags.watch && v.check.state === 'pending') { await sleep(interval); v = await forge('pr.checks', { ...repoArg(flags), ref }); }
      const c = v.check;
      const gh = { none: 'SKIPPED', pending: 'PENDING', success: 'SUCCESS', failure: 'FAILURE' }[c.state];
      if (flags.json || flags.jq) printJson(c.state === 'none' ? [] : [{ name: c.name, state: gh, bucket: c.state === 'success' ? 'pass' : c.state === 'failure' ? 'fail' : 'pending', link: '' }], flags);
      else if (c.state === 'none') console.log('no checks: this repo has no CI command in its charter, so the review is the gate');
      else {
        console.log(`${c.name}\t${c.state === 'success' ? 'pass' : c.state === 'failure' ? 'fail' : 'pending'}\t${c.sha.slice(0, 7)}\t${c.command}`);
        if (c.state === 'failure' && c.output) console.log(`\n${c.output}`);
      }
      process.exitCode = c.state === 'failure' ? 1 : c.state === 'pending' ? 8 : 0;
      return;
    }
    case 'merge': {
      if (flags.auto || flags.admin) throw new Usage('company pr merge has no --auto or --admin: it merges now, after review and a green check');
      const v = await forge('pr.merge', { ...repoArg(flags), ref });
      console.log(v.message);
      console.log(`✓ Deleted branch ${v.branch}`);
      return;
    }
    case 'list': {
      const v = await forge('pr.list', { ...repoArg(flags), state: flags.state ?? 'open' });
      const rows = v.prs.slice(0, Number(flags.limit ?? 30));
      if (flags.json || flags.jq) return printJson(rows, flags);
      if (!rows.length) console.log(`no ${flags.state ?? 'open'} pull requests in ${v.repo}`);
      for (const p of rows) console.log(`#${p.number}\t${p.title}\t${p.headRefName}\t${p.state}`);
      return;
    }
    case 'close': { const v = await forge('pr.close', { ...repoArg(flags), ref }); console.log(`✓ Closed pull request ${v.repo}#${v.number}`); return; }
    default: throw new Usage(`company pr ${sub ?? ''}: create, view, diff, comment, checks, merge, list or close`);
  }
}

async function issue(sub, argv) {
  const { flags, pos } = parse(argv, ['web']);
  switch (sub) {
    case 'create': {
      if (!flags.title) throw new Usage('company issue create needs --title');
      const v = await forge('issue.create', { ...repoArg(flags), title: String(flags.title), body: bodyOf(flags) ?? '', labels: flags.label ?? [] });
      console.log(v.url); return;
    }
    case 'list': {
      const v = await forge('issue.list', { ...repoArg(flags), state: flags.state ?? 'open' });
      if (flags.json || flags.jq) return printJson(v.issues, flags);
      if (!v.issues.length) console.log(`no ${flags.state ?? 'open'} tickets in ${v.repo}`);
      for (const i of v.issues) console.log(`#${i.number}\t${i.title}\t${i.labels.join(',')}`);
      return;
    }
    case 'view': {
      const v = await forge('issue.view', { ...repoArg(flags), ref: pos[0] });
      if (flags.json || flags.jq) return printJson(v.issue, flags);
      console.log(`${v.issue.title} #${v.issue.number} · ${v.issue.state}\n${v.issue.url}\n\n${v.issue.body}`); return;
    }
    case 'close': { const v = await forge('issue.close', { ...repoArg(flags), ref: pos[0] }); console.log(`✓ Closed ticket ${v.repo}#${v.number}`); return; }
    default: throw new Usage(`company issue ${sub ?? ''}: create, list, view or close`);
  }
}

async function repo(sub, argv) {
  const { flags, pos } = parse(argv);
  switch (sub) {
    case 'create': {
      if (!pos[0]) throw new Usage('company repo create <name> [--description "<one line>"]');
      const v = await forge('repo.create', { name: pos[0], description: flags.description ?? '' });
      console.log(`✓ Created ${v.repo}: its checkout is ${v.checkout}`); return;
    }
    case 'list': {
      const v = await forge('repo.list', {});
      if (flags.json || flags.jq) return printJson(v.repos, flags);
      for (const r of v.repos) console.log(`${r.repo}\t${r.checkout ?? '-'}\t${r.description}`);
      return;
    }
    default: throw new Usage(`company repo ${sub ?? ''}: create or list`);
  }
}

const [group, sub, ...rest] = process.argv.slice(2);
try {
  if (group === 'pr') await pr(sub, rest);
  else if (group === 'issue') await issue(sub, rest);
  else if (group === 'repo') await repo(sub, rest);
  else throw new Usage('company pr|issue|repo …');
} catch (e) {
  console.error(e instanceof Usage ? `usage: ${e.message}` : String(e.message ?? e));
  process.exitCode = e instanceof Usage ? 2 : 1;
}
