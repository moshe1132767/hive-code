// New installations remain idle until a device acknowledges full access and chooses projects.
// Existing companies bypass this flow; no consent migration changes their working behaviour.
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { parse, parseDocument } from 'yaml';
import type { Hq } from './hq.ts';
import type { Store } from './store.ts';
import type { HqConfig } from './config.ts';
import type { Caller } from './auth.ts';
import { AuthError } from './auth.ts';
import { sufficientUntil } from './usage.ts';
import { COMPANY_REPO, LOCAL_OWNER, WORKSPACE } from './forge.ts';
import { OWNER } from '@company/shared';

/** A company with no GitHub (git.mode local, forge.ts): no GitHub check, no repo picker; its repos are the forge's. */
const localGit = (hq: Hq) => hq.cfg.git.mode === 'local';
/** The services setup waits for: Claude, and GitHub unless the company has none. */
const services = (hq: Hq) => (localGit(hq) ? ['claude'] : ['claude', 'github']);

function writeSelection(hq: Hq, unique: string[]): void {
  const file = join(hq.cfg.companyDir, 'org.yaml');
  const doc = parseDocument(readFileSync(file, 'utf8'));
  doc.set('setup_repositories', unique);
  writeFileSync(`${file}.setup-tmp`, doc.toString(), { mode: 0o600 });
  renameSync(`${file}.setup-tmp`, file);
  hq.store.setMeta('setup.selected', JSON.stringify(unique));
}

export const CONSENT_VERSION = '2026-11-04';
/** A hosted company (install.sh --address proxy) runs in its own space on Hive Code's server, not on the owner's: its own
 *  text (scripts/install.sh consent_text_hosted, the app's hostedConsent* strings) and version. */
export const HOSTED_CONSENT_VERSION = 'hosted-2026-11-28';
export function consentVersion(cfg: Pick<HqConfig, 'hosted'>): string { return cfg.hosted ? HOSTED_CONSENT_VERSION : CONSENT_VERSION; }
export function setupPending(companyDir: string): boolean {
  try { return parse(readFileSync(join(companyDir, 'org.yaml'), 'utf8'))?.setup === 'pending'; }
  catch { return false; }
}
export function hasConsent(store: Store): boolean {
  return !!store.db.prepare('SELECT 1 FROM consents WHERE version IN (?, ?) LIMIT 1').get(CONSENT_VERSION, HOSTED_CONSENT_VERSION);
}
export function setupMayRun(store: Store, dir: string, hosted = false): boolean {
  // A hosted company is set up from the website's draft before its owner signs in (scripts/quick-setup.mjs): nothing
  // runs until the owner connected Claude and the app said start, or every worker would start on nobody's Claude.
  if (hosted && store.getMeta('setup.started') !== '1') return false;
  return !setupPending(dir) || (hasConsent(store) && store.getMeta('setup.started') === '1');
}

/** The one line a hosted owner reads after "Connect Claude", from the manager, in the owner's language: no questions,
 *  no explanations (his words, 29/11/2026: «לא צריך לספר ללקוחות סיפורי סבתא»). */
export function welcomeLine(language: string, ownerGender: string): string {
  if (language === 'he') return ownerGender === 'female' ? 'החברה שלך מוכנה. תכתבי לי במה להתחיל.' : 'החברה שלך מוכנה. תכתוב לי במה להתחיל.';
  return 'Your company is ready. Tell me what to start with.';
}

// Only named commands with fixed arguments. Tests inject a runner; no login opens in the daemon.
export type SetupCommand = (file: string, args: string[]) => Promise<string>;
export const setupCommand: SetupCommand = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 20_000, maxBuffer: 2 * 1024 * 1024 }, (e, out) => e ? reject(e) : resolve(out));
});
export async function connectionStatus(service: string, run: SetupCommand = setupCommand): Promise<boolean> {
  try {
    if (service === 'claude') {
      // The engine's pinned Claude Code (scripts/install-claude.sh): a new server has no `claude` on PATH at all.
      let bin = 'claude';
      try {
        const { resolveClaudeBin } = (await import('@company/adapter' as string)) as { resolveClaudeBin: () => string };
        bin = resolveClaudeBin();
      } catch { /* not installed by the engine: whatever is on PATH */ }
      const v = JSON.parse(await run(bin, ['auth', 'status', '--json']));
      return v.loggedIn === true;
    }
    if (service === 'github') { await run('gh', ['api', 'user', '--jq', '.login']); return true; }
    throw new Error('invalid service');
  } catch { return false; }
}
/**
 * Claude, as the shifts will run it: the account hq places a new run on (accounts.ts pick). A managed account counts once
 * its sign-in is verified; the CLI's own ~/.claude login by `claude auth status`. With managed accounts only and none
 * verified yet (a hosted company before "Connect Claude"), `account` is the one to sign in: the pinned one, else the first.
 */
export async function claudeStatus(hq: Pick<Hq, 'cfg' | 'accounts' | 'setupCommand'>): Promise<{ connected: boolean; account: string | null; managed: boolean }> {
  const pick = hq.accounts.pick();
  if (pick?.config_dir) return { connected: true, account: pick.name, managed: true };
  const global = hq.cfg.accounts.find(a => !a.managed);
  if (global) return { connected: await connectionStatus('claude', hq.setupCommand), account: global.name, managed: false };
  const managed = hq.cfg.accounts.filter(a => a.managed);
  const want = managed.find(a => a.name === hq.accounts.pinned()) ?? managed[0];
  return { connected: false, account: want?.name ?? null, managed: true };
}
export async function serviceReady(hq: Pick<Hq, 'cfg' | 'accounts' | 'setupCommand'>, service: string): Promise<boolean> {
  return service === 'claude' ? (await claudeStatus(hq)).connected : connectionStatus(service, hq.setupCommand);
}
export async function repositories(page: number, run: SetupCommand = setupCommand) {
  if (!Number.isInteger(page) || page < 1 || page > 1000) throw new AuthError(400, 'invalid page');
  const rows = JSON.parse(await run('gh', ['api', `user/repos?per_page=50&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`])) as
    { full_name: string; description: string | null; archived: boolean; permissions?: { push?: boolean } }[];
  const repos = rows.filter(r => !r.archived && r.permissions?.push).map(r => ({ name: r.full_name, description: r.description ?? '' }));
  return { repos, more: rows.length === 50, page };
}

export interface WorkSettings { parallel: number; autoAccounts: boolean }
export function workSettings(store: Store, cfg: HqConfig): WorkSettings {
  const saved = store.getMeta('work.settings');
  if (saved) {
    const { parallel, autoAccounts } = JSON.parse(saved) as WorkSettings;
    return { parallel, autoAccounts };
  }
  const fresh = setupPending(cfg.companyDir);
  return { parallel: cfg.capacity.maxSlots, autoAccounts: !fresh };
}
export function saveWorkSettings(store: Store, cfg: HqConfig, body: Record<string, unknown>): WorkSettings {
  const v = { ...workSettings(store, cfg), ...body };
  if (!Number.isInteger(v.parallel) || v.parallel < 1 || v.parallel > 32 ||
      typeof v.autoAccounts !== 'boolean') {
    throw new AuthError(400, 'invalid work settings');
  }
  const value: WorkSettings = { parallel: v.parallel, autoAccounts: v.autoAccounts };
  store.setMeta('work.settings', JSON.stringify(value));
  applyWorkSettings(store, cfg);
  store.emit('settings.changed', null, value);
  return value;
}
export function applyWorkSettings(store: Store, cfg: HqConfig): void {
  if (!store.getMeta('work.settings') && !setupPending(cfg.companyDir)) return;
  const v = workSettings(store, cfg);
  // Persist defaults while setup is still pending; removing that marker must not change them.
  if (!store.getMeta('work.settings')) store.setMeta('work.settings', JSON.stringify(v));
  cfg.capacity.maxSlots = v.parallel;
}
export function autoAccounts(store: Store): boolean {
  const saved = store.getMeta('work.settings');
  return saved ? (JSON.parse(saved) as WorkSettings).autoAccounts : true;
}
// APK 2328 reads these fields after both loading and saving. Remove this response-only
// compatibility shim after the new APK is deployed; these values never schedule work.
function workSettingsResponse(settings: WorkSettings) {
  return { settings: { ...settings, nightEnabled: false, nightStart: '23:00', nightEnd: '07:00' } };
}

type Context = { body: () => Promise<Record<string, unknown>>; caller: Caller; url: URL };
type Route = (method: string, path: string, handler: (ctx: Context) => unknown | Promise<unknown>) => unknown;
export function onboardingRoutes(hq: Hq, route: Route): void {
  route('GET', '/api/setup', () => ({ pending: setupPending(hq.cfg.companyDir), consent: hasConsent(hq.store), version: consentVersion(hq.cfg),
    hosted: hq.cfg.hosted === true,
    started: hq.store.getMeta('setup.started') === '1', selected: JSON.parse(hq.store.getMeta('setup.selected') || '[]'), manager: hq.cfg.managerId,
    git_mode: hq.cfg.git.mode }));
  route('POST', '/api/consent', async ({ body, caller }) => {
    const b = await body();
    if (b.accepted !== true || b.version !== consentVersion(hq.cfg) || !['en', 'he'].includes(String(b.language))) throw new AuthError(400, 'invalid consent');
    const device = caller.kind === 'device' ? caller.id : 'terminal';
    if (setupPending(hq.cfg.companyDir)) {
      const file = join(hq.cfg.companyDir, 'org.yaml');
      const doc = parseDocument(readFileSync(file, 'utf8'));
      doc.set('owner_language', b.language);
      writeFileSync(`${file}.consent-tmp`, doc.toString(), { mode: 0o600 });
      renameSync(`${file}.consent-tmp`, file);
    }
    hq.store.db.prepare('INSERT OR IGNORE INTO consents(version,device,language,accepted_at) VALUES(?,?,?,?)').run(consentVersion(hq.cfg), device, b.language, hq.store.now());
    return { consent: true, version: consentVersion(hq.cfg) };
  });
  // `company claim` (scripts/company-claim.mjs): a hosted room made ahead of its owner (install.sh --spare) gets the
  // website's description in org.yaml while hq runs. hq reads the contract again, as at a start, so the manager's name
  // from the website shows at once, with no restart. Only hq's own admin token (the room itself), never a device.
  route('POST', '/api/contract/reload', async ({ caller }) => {
    if (caller.kind !== 'admin') throw new AuthError(403, 'admin only');
    hq.reloadContract();
    // The quick setup's commit goes up to local/company now, as at a restart (forge.ts ensureCompany).
    await hq.forge.ensure().catch((e) => hq.store.emit('forge.sync_failed', null, { error: String((e as Error).message).slice(0, 300) }));
    return { reloaded: true };
  });
  route('POST', '/api/setup/check', async ({ body }) => {
    const { service } = await body();
    if (!['claude', 'github'].includes(String(service))) throw new AuthError(400, 'invalid service');
    // Claude also says which account to connect, for the app's "Connect Claude" (a managed one signs in from the app).
    if (service === 'claude') return { service, ...(await claudeStatus(hq)) };
    // No GitHub in a local company: nothing to connect, so an older app's GitHub row reads as done.
    if (service === 'github' && localGit(hq)) return { service, connected: true, local: true };
    return { service, connected: await connectionStatus(String(service), hq.setupCommand) };
  });
  route('GET', '/api/setup/repos', async ({ url }) => {
    if (localGit(hq)) {
      await hq.forge.ensure();
      return { repos: hq.forge.repos().filter((r) => r.repo !== COMPANY_REPO).map((r) => ({ name: r.repo, description: r.description })), more: false, page: 1 };
    }
    try { return await repositories(Number(url.searchParams.get('page') ?? '1'), hq.setupCommand); }
    catch (e) { if (e instanceof AuthError) throw e; throw new AuthError(403, 'github repositories unavailable'); }
  });
  route('POST', '/api/setup/projects', async ({ body }) => {
    if (!setupPending(hq.cfg.companyDir) || hq.store.getMeta('setup.started') === '1') throw new AuthError(409, 'setup already started');
    if (!hasConsent(hq.store)) throw new AuthError(403, 'consent required');
    const { selected } = await body();
    if (!Array.isArray(selected) || !selected.length || selected.length > 500 || selected.some(r => typeof r !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(r))) throw new AuthError(400, 'invalid repositories');
    const unique = [...new Set(selected)];
    if (localGit(hq) && unique.some((r) => !r.startsWith(`${LOCAL_OWNER}/`))) throw new AuthError(400, 'this company has only local repositories');
    writeSelection(hq, unique);
    return { selected: unique };
  });
  route('POST', '/api/setup/start', async () => {
    if (!setupPending(hq.cfg.companyDir)) {
      // A hosted company set up from the website's draft (company claim → quick-setup.mjs): the owner only connected
      // Claude. The workers may run from now on, and the manager says one line. Nothing else: no setup conversation.
      if (hq.cfg.hosted && hq.store.getMeta('setup.started') !== '1') {
        if (!hasConsent(hq.store)) throw new AuthError(403, 'consent required');
        const ready = await Promise.all(services(hq).map(service => serviceReady(hq, service)));
        if (ready.some(v => !v)) throw new AuthError(409, 'connections required');
        hq.store.setMeta('setup.started', '1');
        const names = hq.mailbox.names;
        hq.mailbox.tell({ msg_id: 'first-company-welcome', from: hq.cfg.managerId, to: OWNER, body: welcomeLine(names.language, names.owner.gender) });
      }
      return { started: true, manager: hq.cfg.managerId };
    }
    // A local company picks nothing: its workspace is the project of every team that needs a repository.
    if (localGit(hq) && hasConsent(hq.store) && !JSON.parse(hq.store.getMeta('setup.selected') || '[]').length) {
      await hq.forge.ensure();
      writeSelection(hq, [`${LOCAL_OWNER}/${WORKSPACE}`]);
    }
    if (!hasConsent(hq.store) || !JSON.parse(hq.store.getMeta('setup.selected') || '[]').length) throw new AuthError(403, 'consent and projects required');
    if (hq.store.getMeta('setup.started') !== '1') {
      const ready = await Promise.all(services(hq).map(service => serviceReady(hq, service)));
      if (ready.some(v => !v)) throw new AuthError(409, 'connections required');
    }
    // Idempotent mailbox ID and state survive retries and process restarts.
    hq.store.setMeta('setup.started', '1');
    const local = localGit(hq)
      ? ' This company has no GitHub: its repositories are local (`company repo list`), so follow the "A company with no GitHub" section of the skill, and never mention GitHub to the owner.'
      : '';
    hq.mailbox.tell({ to: hq.cfg.managerId, body: `Begin company setup using skills/setup/SKILL.md and setup_repositories in org.yaml. Consent is recorded. Continue setup in this conversation, then demonstrate one task with a PR, independent review and owner approval. Never deploy.${local}`, msg_id: 'first-company-setup' });
    return { started: true, manager: hq.cfg.managerId };
  });
  route('GET', '/api/settings/work', () => workSettingsResponse(workSettings(hq.store, hq.cfg)));
  route('POST', '/api/settings/work', async ({ body }) => workSettingsResponse(saveWorkSettings(hq.store, hq.cfg, await body())));
  route('GET', '/api/usage/forecast', () => {
    const accounts = hq.accounts.capacity();
    const u = hq.usageFeed.usage(accounts.map(a => a.name), id => hq.mailbox.label(id));
    const remaining = accounts.length ? accounts.reduce((n, a) => n + (100 - (a.seven_day_pct ?? 0)), 0) / accounts.length : null;
    const resets = accounts.map(a => a.seven_day_resets_at).filter((v): v is number => v != null);
    return { sufficient_until: sufficientUntil(hq.store.now(), u.day_pct, remaining, resets.length ? Math.min(...resets) : null), measured_at: u.measured_at, day_pct: u.day_pct };
  });
}
