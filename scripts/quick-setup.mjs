#!/usr/bin/env node
// The quick setup of a hosted company: the whole contract written from the website's draft, in a second, with no setup
// conversation. `company claim` runs it right after seed-apply, so the company is set up before its owner even signs in
// to Claude, and the owner never answers a question (his words, 29/11/2026: «הלקוח רוצה שיקום לו חברה ולהתראות»).
// It writes what skills/setup writes after the owner's approval, with the draft's choices and the defaults:
//   org.yaml (teams, leads, projects, machines; `setup: pending` and `setup_brief` gone), a charter and a local repo for
//   every team that needs one, a dossier for every lead, the directives the draft suggested, the memory indexes, and
//   "Who we are" in company.md. `company check` must pass, and the result is one commit, as at the end of skills/setup.
//
//   node scripts/quick-setup.mjs --company <COMPANY_HOME> --cache <seed.json> [--no-repos]
//
// Exit codes: 0 set up · 10 already set up · 5 no draft to set up from (the setup conversation stays) · 6 writing or the
// check failed, and every file went back as it was · 2 usage. `--no-repos` (tests) skips `company repo create`.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { cpus, hostname, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { parseDocument } from 'yaml';
import { BRIEF_FILE, monogram, validate } from './seed-apply.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PACK = join(here, '..', 'starter', 'examples', 'directives-pack.md');
// Always in a quick setup: the owner is asked only about what matters, in plain words (his words above).
const ALWAYS = ['ask-only-for', 'plain-language-exact-scope'];

const PERSONALITY = {
  'calm-organized': 'Calm and organized. Keeps a short list of what is open and closes it in order. Not rattled by a mess.',
  'practical-direct': 'Practical and direct. Prefers a small change that works over a big plan. When something is unclear, asks one question and does not guess.',
  'warm-patient': 'Warm and patient with people, exact with facts. Answers only what is known, and says "I will check" otherwise.',
  'quiet-precise': 'Quiet and precise. Says little, checks twice, and reports only what was verified.',
  'curious-creative': 'Curious and creative. Brings a few ideas, picks the one that fits, and drops the rest without fuss.',
  'energetic-persuasive': 'Energetic and persuasive. Writes so that people want to read on, and keeps every claim true.',
  'careful-thorough': 'Careful and thorough. Looks at the details before acting, and leaves things cleaner than found.',
};

/** What the texts call the owner until the owner gives a name: never a question in setup. */
export function ownerTitle(language, gender) {
  if (language === 'he') return gender === 'female' ? 'בעלת החברה' : 'בעל החברה';
  return 'the owner';
}

/** An identity id: the name in lowercase English letters when it is one, otherwise by the team (`marketing-lead`). */
export function identityId(name, key, taken) {
  const plain = String(name).normalize('NFKD').replace(/[^\x00-\x7F]/g, '').toLowerCase().replace(/[^a-z]/g, '');
  const candidates = [/^[a-z]{2,24}$/.test(plain) ? plain : null, `${key}-lead`, `${key}-lead-2`].filter(Boolean);
  for (const c of candidates) if (!taken.has(c)) return c;
  throw new Error(`no free id for ${key}`);
}

/** The pack's rules: `## <key> · <title>`, then `- **Rule:** …` and `- **How:** …`. */
export function packRules(text) {
  const out = new Map();
  let cur = null;
  for (const line of text.split('\n')) {
    const h = /^## ([a-z-]+) · (.+)$/.exec(line);
    if (h) { cur = { key: h[1], title: h[2].trim(), rule: '', how: '' }; out.set(cur.key, cur); continue; }
    if (!cur) continue;
    const r = /^- \*\*Rule:\*\* (.+)$/.exec(line);
    if (r) cur.rule = r[1].trim();
    const w = /^- \*\*How:\*\* (.+)$/.exec(line);
    if (w) cur.how = w[1].trim();
  }
  return out;
}

const yamlStr = (s) => JSON.stringify(String(s));
const ddmmyyyy = (d) => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;

/** Everything a quick setup writes, as {path: text}, plus the new org.yaml. Pure: no disk, no repos. */
export function plan({ orgText, bundle, managerMd, companyMd, directivesMd, projectsIndex, packText, host, today, disk }) {
  const b = validate(bundle);
  if (!b.draft) throw Object.assign(new Error('no draft'), { code: 5 });
  const doc = parseDocument(orgText);
  if (doc.errors.length) throw Object.assign(new Error('org.yaml does not parse'), { code: 6 });
  const managerId = doc.get('manager') || 'manager';
  const date = ddmmyyyy(today);
  const files = {};
  const teamIds = new Set((doc.get('teams')?.items ?? []).map((t) => t.get('id')));
  const taken = new Set(['owner', 'hq', 'manager', managerId, ...teamIds, ...(doc.get('identities')?.items ?? []).map((i) => i.get('id'))]);
  for (const t of b.draft.teams) taken.add(t.key);

  // org.yaml: the owner's fields first, then the machine, then the teams and their leads.
  doc.delete('setup');
  doc.delete('setup_brief');
  if (!String(doc.get('owner_name') ?? '').trim()) doc.set('owner_name', ownerTitle(b.language, b.owner?.gender ?? doc.get('owner_gender')));
  if (!doc.get('timezone')) doc.set('timezone', b.timezone || 'UTC');
  doc.set('machines', [host]);
  const manager = doc.get('identities').items.find((i) => i.get('id') === managerId);
  manager.set('home', host);

  const repos = [];
  const leads = [];
  for (const t of b.draft.teams) {
    const id = identityId(t.lead.name, t.key, taken);
    taken.add(id);
    const project = t.needs_repo;
    leads.push({ ...t, id, project });
    doc.addIn(['teams'], doc.createNode({ id: t.key, name: t.name, kind: project ? 'project' : 'permanent', ...(project ? { project: t.key } : {}),
      symbol: t.symbol, lead: id, members: [], helpers: 'ephemeral' }));
    const mono = monogram(t.lead.name);
    doc.addIn(['identities'], doc.createNode({ id, name: t.lead.name, gender: t.lead.gender, title: t.lead.title, symbol: t.symbol,
      ...(mono ? { monogram: mono } : {}), team: t.key, reports_to: managerId, kind: project ? 'project' : 'permanent',
      lifecycle: 'always-on', home: host, may_open: project ? ['task'] : [], memory_domain: project ? `projects/${t.key}` : 'company',
      grants: [], automations: [] }));
    if (project) {
      repos.push({ name: t.key, description: t.purpose });
      if (!doc.get('projects')?.items) doc.set('projects', doc.createNode([]));
      doc.get('projects').flow = false; // the skeleton's `projects: []`, as a list of blocks once it has one
      doc.addIn(['projects'], doc.createNode({ id: t.key, name: t.name, status: 'active', team: t.key }));
      files[`company/projects/${t.key}.md`] = charter(t, id, host);
      files[`memory/projects/${t.key}/INDEX.md`] = `# ${t.name} (L3)\n\nOwner: ${t.lead.name}. The project's facts and decisions.\n\n| File | What is in it |\n|---|---|\n`;
    }
    files[`company/identities/${id}.md`] = dossier(t, id, project);
  }

  // The manager's dossier: the name from the website, and no setup item left in its role.
  const mName = String(manager.get('name'));
  const mMono = manager.get('monogram');
  files['company/identities/manager.md'] = managerMd
    .replace(/^# Company manager$/m, `# ${mName} · Company manager`)
    .replace(/^Symbol: `explore` · .*$/m, `Symbol: \`explore\`${mMono ? ` · Monogram: ${mMono}` : ''}`)
    .replace(/^- \*\*Setting up the company\.\*\*.*\n/m, '')
    .replace(/ The owner can change it in the setup conversation or after it, in a PR to this file\./, ' The owner can change it in a PR to this file.')
    .replace(/ The exception: the contract files in the setup conversation\./, '');

  // company.md: "Who we are" says what the business is, and the paragraph about the setup conversation is gone.
  const what = b.draft.summary ? `**The business** (from the description on the website): ${b.draft.summary}.` : '';
  const teamsLine = `**The teams:** ${b.draft.teams.map((t) => `${t.name} (${t.lead.name})`).join(', ')}. The company manager is ${mName}.`;
  files['company/company.md'] = companyMd.replace(/^\*\*At first there is only a manager\.\*\*.*$/m, [what, teamsLine].filter(Boolean).join('\n\n'));

  // directives.md: the rules the draft suggested, and the two every quick setup keeps.
  const pack = packRules(packText);
  const keys = [...new Set([...ALWAYS, ...b.draft.rules])].filter((k) => pack.get(k)?.rule);
  const blocks = keys.map((k, i) => {
    const r = pack.get(k);
    return [`## dir-${String(i + 2).padStart(4, '0')} · ${r.title}`, '',
      `- **Quote:** ${r.rule} (paraphrase)`,
      `- **Date:** ${date} · **Scope:** whole company · **Source:** the quick setup from the website's description (examples/directives-pack.md, "${k}")`,
      ...(r.how ? [`- **How:** ${r.how}`] : [])].join('\n');
  });
  const at = directivesMd.indexOf('\n# The directives\n');
  if (at < 0) throw Object.assign(new Error('directives.md has no "# The directives" heading'), { code: 6 });
  files['company/directives.md'] = `${directivesMd.slice(0, at)}\n# The directives\n\n${blocks.join('\n\n')}\n`;

  // memory: one line per project in the index, and the machine as it is.
  const rows = leads.filter((l) => l.project).map((l) => `| [${l.key}](${l.key}/INDEX.md) | ${l.purpose} |`);
  if (rows.length) files['memory/projects/INDEX.md'] = `${projectsIndex.replace(/\n+$/, '')}\n${rows.join('\n')}\n`;
  files['memory/company/machines.md'] = [
    '# The machines', '',
    'One machine. Every machine listed here also appears in `machines` in `company/org.yaml`.', '',
    `## ${host} (the main server)`, '',
    `As of ${date}.`, '',
    `- **Hardware:** ${disk.cpus} cores, ${disk.memGb} GB memory, ${disk.freeGb} GB free disk.`,
    '- **What it is:** the company\'s own room on Hive Code\'s hosting server. The owner reaches the company only through the app.',
    '- **Capacity:** about 2.5 GB memory in all, so one heavy job at a time.',
    '- **Services:** `agent-company-hq` and `company-shift@` (systemd user).',
    '- **Incidents:** none yet.', '',
  ].join('\n');

  const org = doc.toString({ lineWidth: 0 })
    .replace(/^# This is the skeleton the installer creates:.*\n(# .*\n)*?# As long as it is here, the check accepts an empty owner_name and timezone\.\n/m, '# Set up from the description on the website (scripts/quick-setup.mjs).\n');
  return { org, files, repos, summary: `${b.draft.teams.length} teams, manager ${mName}` };
}

function charter(t, lead, host) {
  return `---
project: ${t.key}
status: active
repo: local/${t.key}
machine: ${host}
checkouts:
  - name: ${t.key}
    path: ~/projects/${t.key}
    default_branch: main
    repo: local/${t.key}
worktree_dir: .worktrees
commands: {}
ceo: ${lead}
model: strongest
review: independent
ci: none
merge: worker-squash
deploy: owner-go
night_weight: 1
deviations:
  - what: No CI and no commands yet
    reason: "A new local repository; the review is the gate. A team that adds code with tests adds commands and ci here in a PR"
monitoring: []
grants: []
---

# ${t.name}

The team lead: [${t.lead.name}](../identities/${lead}.md).

## What the project is

${t.purpose}.

## Way of working

Per the default charter in \`company/company.md\`, with the deviation in \`deviations\`.

## Deploy

No production yet.
`;
}

function dossier(t, id, project) {
  const mono = monogram(t.lead.name);
  const week = t.lead.first_week.length ? [`- Ideas for the first week, for when the owner or the manager asks for work: ${t.lead.first_week.join('; ')}.`] : [];
  const role = project ? [
    `- Leads ${t.name}: ${t.purpose}.`,
    `- The owner of the project: the charter ([${t.key}](../projects/${t.key}.md)), its memory (\`memory/projects/${t.key}/\`), and its queue.`,
    '- Breaks the requests into tasks, and opens a task team for each (`open_team`).',
    ...week,
  ] : [
    `- Leads ${t.name}: ${t.purpose}.`,
    '- Works alone, with the browser and the tools. Never calls `open_team`.',
    ...week,
  ];
  const authority = project ? [
    '- Opens task teams in the project.',
    '- Makes technical decisions within the charter. A product decision, GO to production and a change to the charter stay with the owner.',
    '- Has no production permissions (`grants: []`).',
  ] : [
    '- Asks the owner before any new action towards people outside (an email, a message, publishing, a payment).',
    '- Has no production permissions (`grants: []`).',
  ];
  return [`# ${t.lead.name} · ${t.lead.title}`, '', `Symbol: \`${t.symbol}\`${mono ? ` · Monogram: ${mono}` : ''}`, '',
    '## Personality', '', `${PERSONALITY[t.lead.personality]} The personality affects style only.`, '',
    '## Role', '', ...role, '',
    '## Authority', '', ...authority, '',
    '## Automations', '', 'None.', '',
    '## Escalation', '', '- A question that cannot be settled: to the company manager.', '- A product question: to the owner, as an `ask` card.', ''].join('\n');
}

function args(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--no-repos') a.noRepos = true;
    else if (['--company', '--cache'].includes(k) && argv[i + 1] != null) a[k.slice(2)] = argv[++i];
    else { console.error(`unknown argument ${k}`); process.exit(2); }
  }
  if (!a.company || !a.cache) { console.error('usage: quick-setup.mjs --company <COMPANY_HOME> --cache <seed.json> [--no-repos]'); process.exit(2); }
  return a;
}

const exit = (code, msg) => { if (msg) console.error(msg); process.exit(code); };

function main() {
  const a = args(process.argv.slice(2));
  const home = a.company;
  const read = (p) => readFileSync(join(home, p), 'utf8');
  const orgText = read('company/org.yaml');
  const org = parseDocument(orgText);
  if (org.errors.length) exit(6, 'org.yaml does not parse');
  if (org.get('setup') !== 'pending') exit(10, 'the company is already set up');
  if (org.get('setup_brief') == null) exit(5, 'no description from the website');
  let cache;
  try { cache = JSON.parse(readFileSync(a.cache, 'utf8')); } catch { exit(5, 'no cached description'); }

  let p;
  try {
    const disk = (() => { try { const s = statfsSync(home); return Math.round((s.bavail * s.bsize) / 1e9); } catch { return 0; } })();
    p = plan({ orgText, bundle: cache.bundle, managerMd: read('company/identities/manager.md'), companyMd: read('company/company.md'),
      directivesMd: read('company/directives.md'), projectsIndex: read('memory/projects/INDEX.md'), packText: readFileSync(PACK, 'utf8'),
      host: hostname().split('.')[0], today: new Date(), disk: { cpus: cpus().length, memGb: Math.round(totalmem() / 2 ** 30 * 10) / 10, freeGb: disk } });
  } catch (e) { exit(e.code === 5 ? 5 : 6, `nothing changed: ${e.message}`); }

  // A local repo for every team that needs one, through hq's forge (`company repo create`), the way a worker makes one.
  if (!a.noRepos && p.repos.length) {
    const have = new Set(spawnSync(process.execPath, [join(here, 'company-forge.mjs'), 'repo', 'list'], { encoding: 'utf8' }).stdout
      .split('\n').map((l) => l.split('\t')[0]).filter(Boolean));
    for (const r of p.repos) {
      if (have.has(`local/${r.name}`)) continue;
      const c = spawnSync(process.execPath, [join(here, 'company-forge.mjs'), 'repo', 'create', r.name, '--description', r.description], { encoding: 'utf8', timeout: 60_000 });
      if (c.status !== 0) exit(6, `nothing changed: the repository ${r.name} was not created: ${(c.stderr || c.stdout).trim().split('\n').pop()}`);
    }
  }

  // Written aside and moved in; `company check` must pass, else every file goes back as it was.
  const before = new Map();
  const all = { 'company/org.yaml': p.org, ...p.files };
  try {
    for (const [rel, text] of Object.entries(all)) {
      const f = join(home, rel);
      before.set(rel, existsSync(f) ? readFileSync(f, 'utf8') : null);
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(`${f}.quick-tmp`, text, { mode: 0o600 });
      renameSync(`${f}.quick-tmp`, f);
    }
    const brief = join(home, 'company', BRIEF_FILE);
    if (existsSync(brief)) before.set(`company/${BRIEF_FILE}`, readFileSync(brief, 'utf8'));
    rmSync(brief, { force: true });
    const check = spawnSync(process.execPath, [join(here, 'check-contract.mjs'), home], { encoding: 'utf8' });
    if (check.status !== 0) throw new Error(`company check failed: ${(check.stderr || check.stdout).split('\n').filter((l) => l.startsWith('error')).slice(0, 3).join(' ')}`);
  } catch (e) {
    for (const [rel, text] of before) {
      const f = join(home, rel);
      if (text == null) rmSync(f, { force: true }); else writeFileSync(f, text, { mode: 0o600 });
    }
    for (const rel of Object.keys(p.files)) if (rel.endsWith('/INDEX.md') && before.get(rel) == null) { try { if (!readdirSync(dirname(join(home, rel))).length) rmSync(dirname(join(home, rel)), { recursive: true }); } catch { /* gone */ } }
    exit(6, `nothing changed: ${e.message}`);
  }

  // One commit, as at the end of skills/setup. hq pushes it to local/company when it reads the contract again.
  if (existsSync(join(home, '.git'))) {
    const git = (...g) => spawnSync('git', ['-c', 'user.name=hq', '-c', 'user.email=hq@company.local', ...g], { cwd: home, encoding: 'utf8' });
    git('add', '-A');
    const c = git('commit', '--quiet', '-m', 'Set up the company from the description on the website');
    if (c.status !== 0 && !/nothing to commit/.test(c.stdout + c.stderr)) console.error(`the commit failed: ${(c.stderr || c.stdout).trim()}`);
  }
  console.log(p.summary);
}

let direct = false;
try { direct = !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { /* imported */ }
if (direct) main();
