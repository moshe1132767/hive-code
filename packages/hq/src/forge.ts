// A company with no GitHub (config git.mode = local, a hosted company): hq is its forge. Every repo is a bare repo
// under git.forgeDir (`<name>.git`, the contract's is `company.git`) and is called `local/<name>`. Its checkout's
// `origin` is that bare repo, so everything that fetches origin/main, opens worktrees and pushes branches works as on
// GitHub. What GitHub kept, hq keeps (store v46):
//   - a PR is a pushed branch with a title and a body (local_prs), numbered per repo;
//   - its comments carry the reviews, in the same `reviewed: <sha>` / `**Decision: approve**` shape the hooks' gate reads
//     (verdictFor, @company/shared): one rule for both;
//   - a check ("CI") is the charter's command run by hq on the PR's head commit, in a clean worktree of its own;
//   - the merge is a squash onto main, done by hq in the bare repo, only with an approve on the head commit and a
//     green check, exactly as `gh pr merge` is gated;
//   - an issue is a ticket (open_ticket, the night queue).
// Workers use it through `company pr|issue|repo` (scripts/company-forge.mjs) over hq.sock (POST /v1/forge). The owner
// opens a PR from its link: `<app origin>/hq/forge/local/<name>/pull/<n>?k=<capability>`, a read-only page.
import { execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { parse } from 'yaml';
import { ENGINE_ROOT, loadNames, verdictFor } from '@company/shared';
import type { HqConfig } from './config.ts';
import type { Store } from './store.ts';
import { readCharter, type Charter, type Checkout } from './workspace.ts';
import { recordPrMerged } from './merged.ts';
import { recordTaskPr } from './task-prs.ts';
import type { LiveGit } from './live.ts';

export { LOCAL_OWNER, isLocalRepo, parseForgeUrl } from './pr-url.ts';
import { LOCAL_OWNER, isLocalRepo, parseForgeUrl } from './pr-url.ts';
/** The repo of the company's contract (COMPANY_HOME): `local/company`. */
export const COMPANY_REPO = `${LOCAL_OWNER}/company`;
/** The repo every team that needs one gets in a new local company. */
export const WORKSPACE = 'workspace';
/** The one check of a local repo, as `gh pr checks` would name it. */
export const CHECK_NAME = 'company-ci';
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/;

const nameOf = (repo: string) => repo.slice(LOCAL_OWNER.length + 1);

export class ForgeError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export type GitRun = (args: string[], cwd: string, opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<string>;
export const execGit: GitRun = (args, cwd, opts = {}) => new Promise((res, rej) => {
  execFile('git', args, { cwd, env: { ...process.env, ...opts.env, GIT_TERMINAL_PROMPT: '0' }, timeout: opts.timeoutMs ?? 120_000, maxBuffer: 64 * 1024 * 1024 },
    (err, out, stderr) => (err ? rej(new Error(`git ${args[0]}: ${(String(stderr) || err.message).trim().slice(0, 500)}`)) : res(String(out))));
});

/** Runs a check's command in its worktree. Injected in tests. */
export type CheckRunner = (command: string, cwd: string, timeoutMs: number) => Promise<{ ok: boolean; output: string }>;
const OUTPUT_TAIL = 12_000;
export const shellCheck: CheckRunner = (command, cwd, timeoutMs) => new Promise((resolveRun) => {
  // hq's own marks stay out of a project's command.
  const env: NodeJS.ProcessEnv = { ...process.env, CI: '1' };
  delete env.COMPANY_IDENTITY; delete env.COMPANY_SHIFT;
  const p = spawn('bash', ['-c', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let out = '';
  const keep = (b: Buffer) => { out = (out + b.toString('utf8')).slice(-OUTPUT_TAIL); };
  p.stdout.on('data', keep); p.stderr.on('data', keep);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { process.kill(-p.pid!, 'SIGKILL'); } catch { p.kill('SIGKILL'); } }, timeoutMs);
  p.on('error', (e) => { clearTimeout(timer); resolveRun({ ok: false, output: `${out}\n${e.message}`.slice(-OUTPUT_TAIL) }); });
  p.on('close', (code) => {
    clearTimeout(timer);
    resolveRun({ ok: code === 0 && !timedOut, output: (timedOut ? `${out}\n(stopped after ${Math.round(timeoutMs / 60_000)} minutes)` : out).slice(-OUTPUT_TAIL) });
  });
});

interface PrRow {
  repo: string; number: number; branch: string; base: string; title: string; body: string; author: string | null;
  state: 'open' | 'merged' | 'closed'; created_at: number; updated_at: number; merged_at: number | null; merged_by: string | null;
  merge_sha: string | null; merge_base: string | null; head: string | null;
}
interface CommentRow { id: number; author: string | null; body: string; created_at: number }
interface CheckRow { repo: string; sha: string; state: 'pending' | 'success' | 'failure'; command: string | null; output: string | null; started_at: number; finished_at: number | null }
interface IssueRow { repo: string; number: number; title: string; body: string; labels: string; author: string | null; state: 'open' | 'closed'; created_at: number; closed_at: number | null }

export interface CheckState { name: string; sha: string; state: 'none' | 'pending' | 'success' | 'failure'; command: string | null; output: string | null }

const iso = (ms: number | null | undefined) => (ms == null ? null : new Date(ms).toISOString());
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface ForgeDeps { git?: GitRun; check?: CheckRunner }

export class Forge {
  private store: Store;
  private cfg: HqConfig;
  private git: GitRun;
  private runCheck: CheckRunner;
  /** One check at a time: a project's tests are heavy, and the machine is shared with the shifts. */
  private checkQueue: Promise<unknown> = Promise.resolve();
  private key: Buffer | null = null;

  constructor(store: Store, cfg: HqConfig, deps: ForgeDeps = {}) {
    this.store = store; this.cfg = cfg;
    this.git = deps.git ?? execGit;
    this.runCheck = deps.check ?? shellCheck;
    // A check that hq was running when it stopped will never finish: the next `checks` starts it again.
    try { this.store.db.prepare(`DELETE FROM local_checks WHERE state = 'pending'`).run(); } catch { /* before v46 */ }
  }

  get local(): boolean { return this.cfg.git.mode === 'local'; }
  private get forgeDir() { return this.cfg.git.forgeDir; }
  barePath(repo: string): string { return join(this.forgeDir, `${nameOf(repo)}.git`); }

  // ── repos ─────────────────────────────────────────────────────────────────────

  /** A local company's first repos: the contract's forge (COMPANY_HOME's origin) and the workspace. Idempotent; a
   *  GitHub company is never touched. */
  async ensure(): Promise<void> {
    if (!this.local) return;
    mkdirSync(this.forgeDir, { recursive: true, mode: 0o700 });
    await this.ensureCompany();
    if (!existsSync(this.barePath(`${LOCAL_OWNER}/${WORKSPACE}`))) {
      await this.createRepo(WORKSPACE, 'Where the teams keep their documents and their work');
    }
  }

  /** `<forgeDir>/company.git` from COMPANY_HOME, and COMPANY_HOME's `origin` pointed at it. A COMPANY_HOME with an origin
   *  of its own (a GitHub backup) stays as it is. */
  private async ensureCompany(): Promise<void> {
    const home = this.cfg.companyHome;
    if (!existsSync(join(home, '.git'))) return;
    const bare = this.barePath(COMPANY_REPO);
    const url = await this.git(['remote', 'get-url', 'origin'], home).then((s) => s.trim(), () => null);
    if (!url) {
      if (!(await this.git(['rev-parse', '--verify', '--quiet', 'HEAD'], home).then(() => true, () => false))) return; // nothing committed yet
      if (!existsSync(bare)) await this.git(['clone', '--quiet', '--bare', home, bare], this.forgeDir);
      await this.git(['remote', 'add', 'origin', bare], home);
      await this.git(['fetch', '--quiet', 'origin'], home);
      await this.git(['branch', '--quiet', '--set-upstream-to=origin/main', 'main'], home).catch(() => {});
      this.store.emit('forge.repo_created', null, { repo: COMPANY_REPO, path: bare });
      return;
    }
    if (this.inForge(url)) await this.syncCompany();
  }

  /** COMPANY_HOME and its forge, one fast-forward apart: setup's commit goes up; a merged contract PR comes down.
   *  Down only onto a clean main (setup still writing, or someone's edit, is left alone, and said once). */
  async syncCompany(): Promise<'same' | 'pushed' | 'pulled' | 'held'> {
    const home = this.cfg.companyHome;
    if (!existsSync(join(home, '.git'))) return 'held';
    const g = (...a: string[]) => this.git(a, home);
    await g('fetch', '--quiet', 'origin');
    const mine = (await g('rev-parse', 'main').catch(() => '')).trim();
    const theirs = (await g('rev-parse', 'origin/main').catch(() => '')).trim();
    if (!mine || !theirs || mine === theirs) return 'same';
    const ancestor = (a: string, b: string) => g('merge-base', '--is-ancestor', a, b).then(() => true, () => false);
    if (await ancestor(theirs, mine)) { await g('push', '--quiet', 'origin', 'main'); return 'pushed'; }
    const branch = (await g('symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => '')).trim();
    const dirty = (await g('status', '--porcelain', '--untracked-files=no')).trim() !== '';
    if (branch === 'main' && !dirty && await ancestor(mine, theirs)) { await g('merge', '--quiet', '--ff-only', 'origin/main'); return 'pulled'; }
    this.store.emit('forge.company_home_held', null, { main: mine, forge: theirs, dirty, branch });
    return 'held';
  }

  private inForge(url: string): boolean {
    const p = url.replace(/^file:\/\//, '');
    if (!isAbsolute(p)) return false;
    const real = (x: string) => { try { return realpathSync(x); } catch { return resolve(x); } };
    return real(p).startsWith(real(this.forgeDir) + sep);
  }

  /** A new local repo: `<forgeDir>/<name>.git` with main and a README, and its checkout in `<projectsDir>/<name>`. */
  async createRepo(name: string, description = ''): Promise<{ repo: string; bare: string; checkout: string }> {
    if (!NAME.test(name) || name.length > 64 || name.endsWith('.git')) throw new ForgeError(400, `invalid repo name "${name}": letters, digits, dot, dash and underscore`);
    const repo = `${LOCAL_OWNER}/${name}`;
    const bare = this.barePath(repo);
    const checkout = join(this.cfg.git.projectsDir, name);
    if (existsSync(bare)) throw new ForgeError(409, `${repo} already exists (${checkout})`);
    if (existsSync(checkout) && readdirSync(checkout).length) throw new ForgeError(409, `${checkout} already exists and is not empty`);
    mkdirSync(this.forgeDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.cfg.git.projectsDir, { recursive: true });
    await this.git(['init', '--quiet', '--bare', '--initial-branch=main', bare], this.forgeDir);
    if (description) writeFileSync(join(bare, 'description'), `${description.split('\n')[0]!.slice(0, 200)}\n`);
    await this.git(['clone', '--quiet', bare, checkout], this.cfg.git.projectsDir);
    writeFileSync(join(checkout, 'README.md'), `# ${name}\n${description ? `\n${description}\n` : ''}`);
    await this.git(['add', 'README.md'], checkout);
    await this.git(['-c', 'user.name=hq', '-c', 'user.email=hq@company.local', 'commit', '--quiet', '-m', `Start ${name}`], checkout);
    await this.git(['push', '--quiet', '-u', 'origin', 'main'], checkout);
    // hq opens a task's worktree in <checkout>/.worktrees: never part of the repo.
    const exclude = join(checkout, '.git', 'info', 'exclude');
    mkdirSync(dirname(exclude), { recursive: true });
    writeFileSync(exclude, `${existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''}.worktrees/\n`);
    this.store.emit('forge.repo_created', null, { repo, path: bare, checkout });
    return { repo, bare, checkout };
  }

  /** Every repo of the forge, with its checkout when it is the usual one. */
  repos(): { repo: string; description: string; checkout: string | null }[] {
    if (!existsSync(this.forgeDir)) return [];
    return readdirSync(this.forgeDir).filter((f) => f.endsWith('.git') && NAME.test(f.slice(0, -4))).sort().map((f) => {
      const name = f.slice(0, -4);
      const desc = existsSync(join(this.forgeDir, f, 'description')) ? readFileSync(join(this.forgeDir, f, 'description'), 'utf8').trim() : '';
      const checkout = name === 'company' ? this.cfg.companyHome : join(this.cfg.git.projectsDir, name);
      return { repo: `${LOCAL_OWNER}/${name}`, description: desc.startsWith('Unnamed repository') ? '' : desc, checkout: existsSync(checkout) ? checkout : null };
    });
  }

  /** The local repo a directory belongs to (a checkout, or a worktree of one), and its branch. */
  async repoAt(cwd: string): Promise<{ repo: string; checkout: string; branch: string | null }> {
    if (!cwd || !existsSync(cwd)) throw new ForgeError(400, `no such directory: ${cwd}`);
    await this.git(['rev-parse', '--show-toplevel'], cwd).catch(() => { throw new ForgeError(400, `${cwd} is not inside a repository`); });
    // Absolute: a relative answer is relative to cwd, which may be any subdirectory of a worktree.
    const common = resolve(cwd, (await this.git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd)).trim());
    const checkout = basename(common) === '.git' ? dirname(common) : common;
    const url = (await this.git(['remote', 'get-url', 'origin'], checkout).catch(() => '')).trim();
    if (!url || !this.inForge(url)) throw new ForgeError(400, `${checkout} is not a repository of this company (its origin is ${url || 'missing'})`);
    const name = basename(url.replace(/^file:\/\//, '').replace(/\/+$/, ''), '.git');
    const branch = (await this.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd).catch(() => '')).trim() || null;
    return { repo: `${LOCAL_OWNER}/${name}`, checkout, branch };
  }

  private needRepo(repo: string): string {
    if (!isLocalRepo(repo)) throw new ForgeError(400, `not a repository of this company: ${repo}`);
    const bare = this.barePath(repo);
    if (!existsSync(bare)) throw new ForgeError(404, `no repository ${repo}`);
    return bare;
  }

  private async sha(bare: string, ref: string): Promise<string | null> {
    return this.git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], bare).then((s) => s.trim() || null, () => null);
  }

  // ── links ─────────────────────────────────────────────────────────────────────

  private signingKey(): Buffer {
    if (this.key) return this.key;
    const file = join(this.cfg.stateDir, 'forge-key');
    if (!existsSync(file)) {
      mkdirSync(this.cfg.stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
    }
    this.key = Buffer.from(readFileSync(file, 'utf8').trim(), 'hex');
    return this.key;
  }
  private sign(what: string): string { return createHmac('sha256', this.signingKey()).update(what).digest('base64url').slice(0, 22); }
  /** The app's origin: the forge pages are under its /hq, like the API. */
  private webBase(): string {
    const app = this.cfg.auth.appUrl ?? this.cfg.apiUrl;
    try { if (app) return new URL(app).origin; } catch { /* below */ }
    return 'http://127.0.0.1:7480';
  }
  prUrl(repo: string, n: number | string): string { return this.link(repo, 'pull', Number(n)); }
  issueUrl(repo: string, n: number | string): string { return this.link(repo, 'issues', Number(n)); }
  private link(repo: string, kind: 'pull' | 'issues', n: number): string {
    return `${this.webBase()}/hq/forge/${repo}/${kind}/${n}?k=${this.sign(`${repo}#${kind}/${n}`)}`;
  }
  /** The capability in a link is the one hq signed for it. */
  linkOk(repo: string, kind: 'pull' | 'issues', n: number, k: string | null): boolean {
    if (!k || !isLocalRepo(repo)) return false;
    const want = Buffer.from(this.sign(`${repo}#${kind}/${n}`)), got = Buffer.from(k);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  // ── PRs ───────────────────────────────────────────────────────────────────────

  private nextNumber(repo: string): number {
    const r = this.store.db.prepare(`SELECT MAX(n) n FROM (SELECT MAX(number) n FROM local_prs WHERE repo = ? UNION ALL SELECT MAX(number) n FROM local_issues WHERE repo = ?)`)
      .get(repo, repo) as { n: number | null };
    return (r.n ?? 0) + 1;
  }
  private row(repo: string, n: number): PrRow {
    const r = this.store.db.prepare('SELECT * FROM local_prs WHERE repo = ? AND number = ?').get(repo, n) as PrRow | undefined;
    if (!r) throw new ForgeError(404, `no pull request ${repo}#${n}`);
    return r;
  }

  /** A PR by what a worker wrote: a number (`12`, `#12`), its link, or a branch; nothing = the open PR of `branch`. */
  find(repo: string, ref: unknown, branch: string | null): PrRow {
    const s = typeof ref === 'number' ? String(ref) : typeof ref === 'string' ? ref.trim() : '';
    const num = /^#?(\d+)$/.exec(s)?.[1] ?? (parseForgeUrl(s)?.kind === 'pull' ? String(parseForgeUrl(s)!.number) : null);
    if (num) return this.row(parseForgeUrl(s)?.repo ?? repo, Number(num));
    const b = s || branch;
    if (!b) throw new ForgeError(400, 'which pull request? Give its number, or run this from its branch');
    const r = this.store.db.prepare(`SELECT * FROM local_prs WHERE repo = ? AND branch = ? ORDER BY (state = 'open') DESC, number DESC LIMIT 1`).get(repo, b) as PrRow | undefined;
    if (!r) throw new ForgeError(404, `no pull request for the branch ${b} in ${repo}`);
    return r;
  }

  async createPr(a: { repo: string; branch: string; title: string; body?: string; base?: string; author: string | null }): Promise<{ number: number; url: string }> {
    const bare = this.needRepo(a.repo);
    const base = a.base || 'main';
    const branch = a.branch.trim();
    if (!branch || branch === base) throw new ForgeError(400, `a pull request needs a branch of its own, not ${base}`);
    const title = a.title.trim();
    if (!title) throw new ForgeError(400, 'a pull request needs a title (--title)');
    const head = await this.sha(bare, `refs/heads/${branch}`);
    if (!head) throw new ForgeError(409, `the branch ${branch} is not in ${a.repo} yet: \`git push -u origin ${branch}\` first`);
    const baseSha = await this.sha(bare, `refs/heads/${base}`);
    if (!baseSha) throw new ForgeError(409, `${a.repo} has no ${base}`);
    const open = this.store.db.prepare(`SELECT number FROM local_prs WHERE repo = ? AND branch = ? AND state = 'open'`).get(a.repo, branch) as { number: number } | undefined;
    if (open) throw new ForgeError(409, `a pull request for the branch ${branch} already exists: ${this.prUrl(a.repo, open.number)}`);
    const ahead = Number((await this.git(['rev-list', '--count', `${baseSha}..${head}`], bare)).trim());
    if (!ahead) throw new ForgeError(422, `no commits between ${base} and ${branch}`);
    const now = this.store.now();
    const number = this.store.db.transaction(() => {
      const n = this.nextNumber(a.repo);
      this.store.db.prepare(`INSERT INTO local_prs(repo, number, branch, base, title, body, author, state, created_at, updated_at, head)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`).run(a.repo, n, branch, base, title.slice(0, 300), (a.body ?? '').slice(0, 65_000), a.author, now, now, head);
      return n;
    })();
    const url = this.prUrl(a.repo, number);
    this.store.emit('forge.pr_opened', a.author, { repo: a.repo, number, branch, url });
    return { number, url };
  }

  /** The branch's commit now; a merged or deleted branch keeps the one it had. */
  private async headOf(r: PrRow): Promise<string> {
    if (r.state !== 'open') return r.head ?? '';
    const now = await this.sha(this.barePath(r.repo), `refs/heads/${r.branch}`);
    if (now && now !== r.head) this.store.db.prepare('UPDATE local_prs SET head = ?, updated_at = ? WHERE repo = ? AND number = ?').run(now, this.store.now(), r.repo, r.number);
    return now ?? r.head ?? '';
  }

  /** The range of the PR: what the branch adds to main (merge base…head), or what the merge brought. */
  private async range(r: PrRow, head: string): Promise<[string, string] | null> {
    if (r.state === 'merged' && r.merge_base && r.merge_sha) return [r.merge_base, r.merge_sha];
    const bare = this.barePath(r.repo);
    const base = await this.sha(bare, `refs/heads/${r.base}`);
    if (!base || !head) return null;
    const mb = (await this.git(['merge-base', base, head], bare).catch(() => '')).trim();
    return mb ? [mb, head] : null;
  }

  private comments(r: PrRow): CommentRow[] {
    return this.store.db.prepare('SELECT id, author, body, created_at FROM local_pr_comments WHERE repo = ? AND number = ? ORDER BY id').all(r.repo, r.number) as CommentRow[];
  }

  /** The PR as `gh pr view --json` would print it: the hooks' gate, task-product.ts and the workers read the same fields. */
  async view(repo: string, n: number): Promise<Record<string, unknown>> {
    this.needRepo(repo);
    const r = this.row(repo, n);
    const head = await this.headOf(r);
    const range = await this.range(r, head);
    const bare = this.barePath(repo);
    const files = range ? (await this.git(['diff', '--numstat', '--find-renames', range[0], range[1]], bare)).split('\n').filter(Boolean).map((l) => {
      const [add, del, ...p] = l.split('\t');
      return { path: p.join('\t'), additions: Number(add) || 0, deletions: Number(del) || 0 };
    }) : [];
    const check = head ? this.checkRow(repo, head) : undefined;
    const command = this.ciCommand(repo);
    const checks = command && head ? [{
      __typename: 'CheckRun', name: CHECK_NAME, workflowName: CHECK_NAME,
      status: !check ? 'QUEUED' : check.state === 'pending' ? 'IN_PROGRESS' : 'COMPLETED',
      conclusion: check?.state === 'success' ? 'SUCCESS' : check?.state === 'failure' ? 'FAILURE' : null,
      startedAt: iso(check?.started_at), completedAt: iso(check?.finished_at), detailsUrl: this.prUrl(repo, n),
    }] : [];
    return {
      number: r.number, title: r.title, body: r.body, url: this.prUrl(repo, r.number),
      state: r.state === 'open' ? 'OPEN' : r.state === 'merged' ? 'MERGED' : 'CLOSED', isDraft: false,
      headRefName: r.branch, baseRefName: r.base, headRefOid: head,
      author: { login: r.author ?? 'unknown' }, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
      mergedAt: iso(r.merged_at), mergedBy: r.merged_by ? { login: r.merged_by } : null, mergeCommit: r.merge_sha ? { oid: r.merge_sha } : null,
      comments: this.comments(r).map((c) => ({ author: { login: c.author ?? 'unknown' }, body: c.body, createdAt: iso(c.created_at) })),
      reviews: [],
      files, changedFiles: files.length,
      additions: files.reduce((s, f) => s + f.additions, 0), deletions: files.reduce((s, f) => s + f.deletions, 0),
      statusCheckRollup: checks,
    };
  }

  /** A forge link's PR in `gh pr view --json` shape; null when the link is not a forge PR. */
  async viewByUrl(url: string): Promise<Record<string, unknown> | null> {
    const p = parseForgeUrl(url);
    if (!p || p.kind !== 'pull') return null;
    return this.view(p.repo, p.number);
  }

  async diff(repo: string, n: number, nameOnly = false): Promise<string> {
    this.needRepo(repo);
    const r = this.row(repo, n);
    const range = await this.range(r, await this.headOf(r));
    if (!range) return '';
    return this.git(['diff', '--no-color', '--find-renames', ...(nameOnly ? ['--name-only'] : []), range[0], range[1]], this.barePath(repo));
  }

  comment(repo: string, n: number, author: string | null, body: string): { id: number; url: string } {
    this.needRepo(repo);
    const r = this.row(repo, n);
    const text = body.replace(/\r\n/g, '\n');
    if (!text.trim()) throw new ForgeError(400, 'an empty comment (--body or --body-file)');
    const now = this.store.now();
    const id = Number(this.store.db.prepare('INSERT INTO local_pr_comments(repo, number, author, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(repo, r.number, author, text.slice(0, 65_000), now).lastInsertRowid);
    this.store.db.prepare('UPDATE local_prs SET updated_at = ? WHERE repo = ? AND number = ?').run(now, repo, r.number);
    this.store.emit('forge.pr_comment', author, { repo, number: r.number });
    return { id, url: `${this.prUrl(repo, r.number)}#comment-${id}` };
  }

  close(repo: string, n: number, by: string | null): void {
    this.needRepo(repo);
    const r = this.row(repo, n);
    if (r.state === 'merged') throw new ForgeError(409, `${repo}#${n} is already merged`);
    this.store.db.prepare(`UPDATE local_prs SET state = 'closed', updated_at = ? WHERE repo = ? AND number = ?`).run(this.store.now(), repo, n);
    this.store.emit('forge.pr_closed', by, { repo, number: n });
  }

  list(repo: string, state: 'open' | 'merged' | 'closed' | 'all' = 'open'): Record<string, unknown>[] {
    this.needRepo(repo);
    const rows = (state === 'all'
      ? this.store.db.prepare('SELECT * FROM local_prs WHERE repo = ? ORDER BY number DESC LIMIT 500').all(repo)
      : this.store.db.prepare('SELECT * FROM local_prs WHERE repo = ? AND state = ? ORDER BY number DESC LIMIT 500').all(repo, state)) as PrRow[];
    return rows.map((r) => ({ number: r.number, title: r.title, headRefName: r.branch, baseRefName: r.base, url: this.prUrl(repo, r.number),
      state: r.state === 'open' ? 'OPEN' : r.state === 'merged' ? 'MERGED' : 'CLOSED', author: { login: r.author ?? 'unknown' },
      createdAt: iso(r.created_at), mergedAt: iso(r.merged_at) }));
  }

  /** task-product.ts's read of a repo's PRs and their branches, as `gh pr list --json url,headRefName` gives it. */
  branchPrs(repo: string): { url: string; head: string }[] {
    if (!existsSync(this.barePath(repo))) return [];
    const rows = this.store.db.prepare('SELECT number, branch FROM local_prs WHERE repo = ? ORDER BY number DESC LIMIT 400').all(repo) as { number: number; branch: string }[];
    return rows.map((r) => ({ url: this.prUrl(repo, r.number), head: r.branch }));
  }

  // ── checks ────────────────────────────────────────────────────────────────────

  /** The charter that has this repo among its checkouts, with the checkout. */
  private charterOf(repo: string): { charter: Charter; checkout: Checkout; ci: string | null } | null {
    const dir = join(this.cfg.companyDir, 'projects');
    if (!existsSync(dir)) return null;
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.md')).sort()) {
      const charter = readCharter(this.cfg.companyDir, f.slice(0, -3));
      const checkout = charter?.checkouts.find((c) => c.repo === repo);
      if (!charter || !checkout) continue;
      let ci: string | null = null;
      try {
        const m = readFileSync(join(dir, f), 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
        const fm = (m ? parse(m[1]!) : {}) as Record<string, unknown> | null;
        ci = typeof fm?.ci === 'string' ? fm.ci : null;
      } catch { /* readCharter already said invalid */ }
      return { charter, checkout, ci };
    }
    return null;
  }

  /** What "CI" is for a local repo: the contract's own check for the company's repo; else the charter's `commands.ci`,
   *  or its `install` then `test`. None (no charter, `ci: none`, no such command): nothing to wait for, the review is the gate. */
  ciCommand(repo: string): string | null {
    if (repo === COMPANY_REPO) return `node ${JSON.stringify(join(ENGINE_ROOT, 'scripts', 'check-contract.mjs'))} --home "$PWD"`;
    const c = this.charterOf(repo);
    if (!c || c.ci === 'none') return null;
    const cmd = c.charter.commands;
    if (cmd.ci) return cmd.ci;
    if (!cmd.test) return null;
    return [cmd.install, cmd.test].filter(Boolean).join(' && ');
  }

  private checkRow(repo: string, sha: string): CheckRow | undefined {
    return this.store.db.prepare('SELECT * FROM local_checks WHERE repo = ? AND sha = ?').get(repo, sha) as CheckRow | undefined;
  }

  /** The check of the PR's head commit; started when it never ran (`start`), or again after a failure (`rerun`). */
  async checks(repo: string, n: number, o: { start?: boolean; rerun?: boolean } = {}): Promise<CheckState> {
    this.needRepo(repo);
    const r = this.row(repo, n);
    const sha = await this.headOf(r);
    const command = this.ciCommand(repo);
    if (!command || !sha) return { name: CHECK_NAME, sha, state: 'none', command, output: null };
    let row = this.checkRow(repo, sha);
    if (row && o.rerun && row.state === 'failure') {
      this.store.db.prepare('DELETE FROM local_checks WHERE repo = ? AND sha = ?').run(repo, sha);
      row = undefined;
    }
    if (!row && (o.start ?? true)) {
      this.store.db.prepare(`INSERT OR IGNORE INTO local_checks(repo, sha, state, command, started_at) VALUES (?, ?, 'pending', ?, ?)`).run(repo, sha, command, this.store.now());
      this.checkQueue = this.checkQueue.then(() => this.runOne(repo, sha, command)).catch(() => {});
      row = this.checkRow(repo, sha);
    }
    return { name: CHECK_NAME, sha, state: row?.state ?? 'pending', command, output: row?.output ?? null };
  }

  /** Waits for the check in flight (tests, and `checks --watch` through hq). */
  idle(): Promise<unknown> { return this.checkQueue; }

  private async runOne(repo: string, sha: string, command: string): Promise<void> {
    const bare = this.barePath(repo);
    const dir = mkdtempSync(join(tmpdir(), 'forge-check-'));
    const wt = join(dir, 'wt');
    let ok = false, output = '';
    try {
      await this.git(['worktree', 'add', '--quiet', '--detach', wt, sha], bare);
      ({ ok, output } = await this.runCheck(command, wt, this.cfg.git.checkTimeoutMs));
    } catch (e) {
      output = `the check could not start: ${(e as Error).message}`;
    } finally {
      await this.git(['worktree', 'remove', '--force', wt], bare).catch(() => {});
      await this.git(['worktree', 'prune'], bare).catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
    this.store.db.prepare('UPDATE local_checks SET state = ?, output = ?, finished_at = ? WHERE repo = ? AND sha = ?')
      .run(ok ? 'success' : 'failure', output, this.store.now(), repo, sha);
    this.store.emit('forge.check', null, { repo, sha, state: ok ? 'success' : 'failure' });
  }

  // ── merge ─────────────────────────────────────────────────────────────────────

  /** Squash-merge onto main, gated exactly as `gh pr merge` is (dir-0011): an approve on the head commit, and a green check. */
  async merge(repo: string, n: number, by: string | null): Promise<{ sha: string; message: string; branch: string }> {
    const bare = this.needRepo(repo);
    const r = this.row(repo, n);
    if (r.state === 'merged') throw new ForgeError(409, `${repo}#${n} is already merged (${(r.merge_sha ?? '').slice(0, 7)})`);
    if (r.state === 'closed') throw new ForgeError(409, `${repo}#${n} is closed`);
    const head = await this.headOf(r);
    if (!head) throw new ForgeError(409, `the branch ${r.branch} is gone from ${repo}`);
    const what = `${repo}#${n}`;
    const verdict = verdictFor({ headRefOid: head, comments: this.comments(r).map((c) => ({ body: c.body, createdAt: iso(c.created_at) ?? '' })) });
    if (verdict !== 'approve') {
      throw new ForgeError(409, `Merge of ${what} blocked: there is no recorded approve on the latest commit (\`${head.slice(0, 7)}\`). `
        + (verdict === 'changes' ? 'The latest review on this commit is `changes`. Fix, push, then a narrow review of the fixes (or, if that was already the narrow one, a `fixed-after-narrow` comment). '
          : 'No comment was found with a `reviewed: <sha>` that matches this commit. ')
        + 'An independent reviewer (skills/reviewer) writes `company pr comment <n> --body-file -` with the line `reviewed: <headRefOid>` followed by `**Decision: approve**`.');
    }
    const check = await this.checks(repo, n, { start: true });
    if (check.state === 'pending') throw new ForgeError(409, `Merge of ${what} blocked: the check (\`${CHECK_NAME}\`) is still running on \`${head.slice(0, 7)}\`. Wait: \`company pr checks ${n} --watch\`.`);
    if (check.state === 'failure') throw new ForgeError(409, `Merge of ${what} blocked: the check (\`${CHECK_NAME}\`) failed on \`${head.slice(0, 7)}\`. Read it with \`company pr checks ${n}\`, fix, push, and wait again.`);
    // Two tries: main may move under us (another merge, a registry write), and then we start again from the new main.
    for (let attempt = 0; attempt < 2; attempt++) {
      const base = await this.sha(bare, `refs/heads/${r.base}`);
      if (!base) throw new ForgeError(409, `${repo} has no ${r.base}`);
      const sha = await this.squash(bare, r, base, head);
      const moved = await this.git(['update-ref', `refs/heads/${r.base}`, sha, base], bare).then(() => true, () => false);
      if (!moved) continue;
      await this.git(['update-ref', '-d', `refs/heads/${r.branch}`, head], bare).catch(() => {});
      const now = this.store.now();
      this.store.db.prepare(`UPDATE local_prs SET state = 'merged', merged_at = ?, merged_by = ?, merge_sha = ?, merge_base = ?, head = ?, updated_at = ? WHERE repo = ? AND number = ?`)
        .run(now, by, sha, base, head, now, repo, n);
      this.store.emit('forge.pr_merged', by, { repo, number: n, sha });
      if (repo === COMPANY_REPO) await this.syncCompany().catch((e) => this.store.emit('forge.sync_failed', null, { error: String((e as Error).message).slice(0, 300) }));
      return { sha, branch: r.branch, message: `✓ Squashed and merged pull request ${what} (${r.title})` };
    }
    throw new ForgeError(409, `Merge of ${what} did not go through: ${r.base} kept moving. Try again.`);
  }

  /** The squash commit of [head] onto [base], made in a worktree of its own; refused on a conflict. */
  private async squash(bare: string, r: PrRow, base: string, head: string): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'forge-merge-'));
    const wt = join(dir, 'wt');
    try {
      await this.git(['worktree', 'add', '--quiet', '--detach', wt, base], bare);
      const w = (args: string[], env?: NodeJS.ProcessEnv) => this.git(args, wt, { env });
      try { await w(['merge', '--squash', '--quiet', head]); }
      catch { throw new ForgeError(409, `${r.repo}#${r.number} conflicts with ${r.base}: rebase the branch on origin/${r.base}, push, and get a review of the new commit.`); }
      if (await w(['diff', '--cached', '--quiet']).then(() => true, () => false)) throw new ForgeError(409, `${r.repo}#${r.number} changes nothing on ${r.base}`);
      const subjects = (await this.git(['log', '--format=* %s', `${base}..${head}`], bare)).trim();
      const message = `${r.title} (#${r.number})${subjects ? `\n\n${subjects}` : ''}\n`;
      const who = r.author ?? 'company';
      await w(['commit', '--quiet', '--no-verify', '-m', message], {
        GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: `${who}@company.local`, GIT_COMMITTER_NAME: 'hq', GIT_COMMITTER_EMAIL: 'hq@company.local',
      });
      return (await w(['rev-parse', 'HEAD'])).trim();
    } finally {
      await this.git(['worktree', 'remove', '--force', wt], bare).catch(() => {});
      await this.git(['worktree', 'prune'], bare).catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ── issues (tickets) ──────────────────────────────────────────────────────────

  issueCreate(repo: string, a: { title: string; body?: string; labels?: string[]; author: string | null }): { number: number; url: string } {
    this.needRepo(repo);
    const title = a.title.trim();
    if (!title) throw new ForgeError(400, 'a ticket needs a title');
    const now = this.store.now();
    const number = this.store.db.transaction(() => {
      const n = this.nextNumber(repo);
      this.store.db.prepare(`INSERT INTO local_issues(repo, number, title, body, labels, author, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`)
        .run(repo, n, title.slice(0, 300), (a.body ?? '').slice(0, 65_000), JSON.stringify((a.labels ?? []).filter((l) => typeof l === 'string' && l).slice(0, 20)), a.author, now);
      return n;
    })();
    const url = this.issueUrl(repo, number);
    this.store.emit('forge.issue_opened', a.author, { repo, number, url });
    return { number, url };
  }

  issueList(repo: string, state: 'open' | 'closed' | 'all' = 'open'): { number: number; title: string; body: string; labels: string[]; createdAt: string; state: string; url: string }[] {
    if (!existsSync(this.barePath(repo))) return [];
    const rows = (state === 'all'
      ? this.store.db.prepare('SELECT * FROM local_issues WHERE repo = ? ORDER BY number DESC LIMIT 500').all(repo)
      : this.store.db.prepare('SELECT * FROM local_issues WHERE repo = ? AND state = ? ORDER BY number DESC LIMIT 500').all(repo, state)) as IssueRow[];
    return rows.map((r) => ({ number: r.number, title: r.title, body: r.body, labels: JSON.parse(r.labels) as string[], createdAt: iso(r.created_at)!,
      state: r.state === 'open' ? 'OPEN' : 'CLOSED', url: this.issueUrl(repo, r.number) }));
  }

  issueClose(repo: string, n: number, by: string | null): void {
    this.needRepo(repo);
    const r = this.store.db.prepare(`UPDATE local_issues SET state = 'closed', closed_at = ? WHERE repo = ? AND number = ? AND state = 'open'`).run(this.store.now(), repo, n);
    if (!r.changes && !this.store.db.prepare('SELECT 1 FROM local_issues WHERE repo = ? AND number = ?').get(repo, n)) throw new ForgeError(404, `no ticket ${repo}#${n}`);
    this.store.emit('forge.issue_closed', by, { repo, number: n });
  }

  // ── what production runs (live.ts) ────────────────────────────────────────────

  /** live.ts's view of a local repo: whether a PR merged, its commit and files, and git ancestry. */
  liveGit(): LiveGit {
    return {
      pr: async (repo, n) => {
        const r = this.store.db.prepare('SELECT * FROM local_prs WHERE repo = ? AND number = ?').get(repo, Number(n)) as PrRow | undefined;
        if (!r || r.state !== 'merged' || !r.merge_sha || !r.merge_base) return { merged: false, sha: null, files: [] };
        const files = (await this.git(['diff', '--name-only', r.merge_base, r.merge_sha], this.barePath(repo))).split('\n').filter(Boolean);
        return { merged: true, sha: r.merge_sha, files };
      },
      contains: async (repo, ancestor, tip) => this.git(['merge-base', '--is-ancestor', ancestor, tip], this.barePath(repo)).then(() => true, () => false),
    };
  }

  // ── the worker API (POST /v1/forge on hq.sock) ────────────────────────────────

  /** One `company pr|issue|repo` call. `identity` and `shift` come from the shift's environment; the socket is the auth. */
  async request(raw: unknown): Promise<Record<string, unknown>> {
    if (!this.local) throw new ForgeError(409, 'this company works on GitHub: use `gh`, not `company pr`');
    const a = (raw ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    const op = str(a.op);
    const identity = str(a.identity) || null;
    if (op === 'repo.create') return { ...(await this.createRepo(str(a.name).trim(), str(a.description).trim())) };
    if (op === 'repo.list') return { repos: this.repos() };
    const at = a.repo ? null : await this.repoAt(str(a.cwd));
    const repo = str(a.repo) || at!.repo;
    this.needRepo(repo);
    const branch = at?.branch ?? null;
    switch (op) {
      case 'pr.create': {
        const made = await this.createPr({ repo, branch: str(a.branch) || branch || '', title: str(a.title), body: str(a.body), base: str(a.base) || undefined, author: identity });
        this.recordCreate(a, made.url);
        return { repo, ...made };
      }
      case 'pr.view': { const r = this.find(repo, a.ref, branch); return { repo, pr: await this.view(repo, r.number) }; }
      case 'pr.diff': { const r = this.find(repo, a.ref, branch); return { repo, number: r.number, diff: await this.diff(repo, r.number, a.nameOnly === true) }; }
      case 'pr.comment': { const r = this.find(repo, a.ref, branch); return { repo, number: r.number, ...this.comment(repo, r.number, identity, str(a.body)) }; }
      case 'pr.checks': {
        const r = this.find(repo, a.ref, branch);
        return { repo, number: r.number, check: await this.checks(repo, r.number, { start: a.start !== false, rerun: a.rerun === true }) };
      }
      case 'pr.merge': {
        const r = this.find(repo, a.ref, branch);
        const m = await this.merge(repo, r.number, identity);
        this.recordMerge(a, repo, r.number, r.title);
        return { repo, number: r.number, merged: true, ...m };
      }
      case 'pr.close': { const r = this.find(repo, a.ref, branch); this.close(repo, r.number, identity); return { repo, number: r.number, closed: true }; }
      case 'pr.list': return { repo, prs: this.list(repo, (['open', 'merged', 'closed', 'all'].includes(str(a.state)) ? str(a.state) : 'open') as 'open') };
      case 'issue.create': return { repo, ...this.issueCreate(repo, { title: str(a.title), body: str(a.body), labels: Array.isArray(a.labels) ? a.labels.map(String) : [], author: identity }) };
      case 'issue.list': return { repo, issues: this.issueList(repo, (['open', 'closed', 'all'].includes(str(a.state)) ? str(a.state) : 'open') as 'open') };
      case 'issue.view': {
        const n = Number(String(a.ref ?? '').replace('#', ''));
        const issue = this.issueList(repo, 'all').find((i) => i.number === n);
        if (!issue) throw new ForgeError(404, `no ticket ${repo}#${n}`);
        return { repo, issue };
      }
      case 'issue.close': { const n = Number(String(a.ref ?? '').replace('#', '')); this.issueClose(repo, n, identity); return { repo, number: n, closed: true }; }
      default: throw new ForgeError(400, `unknown forge op: ${op}`);
    }
  }

  private shiftOf(a: Record<string, unknown>): { id: string; identity: string; task_id: number | null } | null {
    if (typeof a.shift !== 'string' || !a.shift) return null;
    const row = this.store.db.prepare('SELECT id, identity, task_id FROM shifts WHERE id = ?').get(a.shift) as { id: string; identity: string; task_id: number | null } | undefined;
    return row && row.identity === a.identity ? row : null;
  }

  /** The PR is the task's, as a `gh pr create` in the task's own shift makes it (task-prs.ts). */
  private recordCreate(a: Record<string, unknown>, url: string): void {
    const s = this.shiftOf(a);
    if (s) recordTaskPr(this.store, s.task_id, s.identity, url, s.id, this.cfg.companyDir);
  }

  /** The company map's `pr.merged`, as the spool records a `gh pr merge` (shifts.ts noteMerge). */
  private recordMerge(a: Record<string, unknown>, repo: string, number: number, title: string): void {
    const s = this.shiftOf(a);
    const identity = typeof a.identity === 'string' && a.identity ? a.identity : null;
    const task = s?.task_id == null ? undefined : this.store.db.prepare('SELECT project FROM tasks WHERE id = ?').get(s.task_id) as { project: string | null } | undefined;
    const own = identity ? (this.store.db.prepare('SELECT project FROM identities WHERE id = ?').get(identity) as { project: string | null } | undefined)?.project ?? null : null;
    recordPrMerged(this.store, { repo, number, title, project: task?.project ?? own, by: identity });
  }

  // ── the owner's read-only page ────────────────────────────────────────────────

  /** GET /forge/local/<name>/pull/<n>?k=…: the PR, its reviews and its diff, for the link in the app. */
  async page(repo: string, kind: 'pull' | 'issues', n: number, k: string | null): Promise<{ status: number; html: string }> {
    if (!this.linkOk(repo, kind, n, k) || !existsSync(this.barePath(repo))) return { status: 404, html: shell('Not found', '<p>Not found.</p>', 'en') };
    const lang = loadNames(this.cfg.companyDir).language === 'he' ? 'he' : 'en';
    const t = lang === 'he'
      ? { change: 'שינוי', ticket: 'משימה', open: 'פתוח', merged: 'מוזג', closed: 'סגור', by: 'מאת', reviews: 'סקירות והערות', files: 'קבצים', none: 'אין עדיין.', check: 'בדיקה' }
      : { change: 'Change', ticket: 'Ticket', open: 'Open', merged: 'Merged', closed: 'Closed', by: 'by', reviews: 'Reviews and comments', files: 'Files', none: 'None yet.', check: 'Check' };
    if (kind === 'issues') {
      const i = this.issueList(repo, 'all').find((x) => x.number === n);
      if (!i) return { status: 404, html: shell('Not found', '<p>Not found.</p>', lang) };
      return { status: 200, html: shell(i.title, `<h1>${esc(i.title)}</h1><p class="meta">${t.ticket} #${n} · ${i.state === 'OPEN' ? t.open : t.closed}</p><pre class="body">${esc(i.body)}</pre>`, lang) };
    }
    let v: Record<string, any>;
    try { v = await this.view(repo, n); } catch { return { status: 404, html: shell('Not found', '<p>Not found.</p>', lang) }; }
    const state = v.state === 'OPEN' ? t.open : v.state === 'MERGED' ? t.merged : t.closed;
    const diff = await this.diff(repo, n).catch(() => '');
    const lines = diff.slice(0, 400_000).split('\n').map((l) => `<span class="${l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : l.startsWith('@@') ? 'hunk' : ''}">${esc(l)}</span>`).join('\n');
    const comments = (v.comments as { author: { login: string }; body: string; createdAt: string }[]).map((c) =>
      `<div class="comment"><p class="meta">${esc(c.author.login)} · ${esc(c.createdAt.slice(0, 16).replace('T', ' '))}</p><pre>${esc(c.body)}</pre></div>`).join('') || `<p>${t.none}</p>`;
    const check = (v.statusCheckRollup as { conclusion: string | null; status: string }[])[0];
    const body = `<h1>${esc(v.title)}</h1>
<p class="meta">${t.change} #${n} · ${state} · ${t.by} ${esc(v.author.login)} · ${esc(v.headRefName)}${check ? ` · ${t.check}: ${esc(check.conclusion ?? check.status)}` : ''}</p>
${v.body ? `<pre class="body">${esc(v.body)}</pre>` : ''}
<h2>${t.reviews}</h2>${comments}
<h2>${t.files} (${v.changedFiles})</h2><pre class="diff" dir="ltr">${lines}</pre>`;
    return { status: 200, html: shell(v.title, body, lang) };
  }
}

function shell(title: string, body: string, lang: 'he' | 'en'): string {
  return `<!doctype html><html lang="${lang}" dir="${lang === 'he' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>
:root{color-scheme:light dark;--bg:#fbfaf7;--text:#1d1c1a;--muted:#6b6860;--line:#e4e1da;--add:#e6f4ea;--del:#fdecea}
@media (prefers-color-scheme:dark){:root{--bg:#161513;--text:#ecebe7;--muted:#a19e96;--line:#34322e;--add:#1d3324;--del:#3a1f1c}}
body{margin:0;padding:16px;max-width:960px;margin-inline:auto;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,sans-serif}
h1{font-size:20px;margin:8px 0}h2{font-size:16px;margin:24px 0 8px}.meta{color:var(--muted);margin:4px 0}
pre{white-space:pre-wrap;word-break:break-word;font:13px/1.45 ui-monospace,monospace;margin:0}
.body,.comment{border:1px solid var(--line);border-radius:8px;padding:12px;margin:8px 0}
.diff{border:1px solid var(--line);border-radius:8px;padding:12px;overflow-x:auto;white-space:pre}
.add{background:var(--add)}.del{background:var(--del)}.hunk{color:var(--muted)}
</style></head><body>${body}</body></html>`;
}
