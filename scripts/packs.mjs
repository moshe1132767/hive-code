// Ready-made companies: starter/packs/<id>/. A pack is a team that was built and tested in advance, with its dossiers,
// charters, skills, lessons, a plan for the first week and, for a team that starts a new repository, the skeleton of
// its product. Packs ship inside the engine release. A code from the website only names one (scripts/seed-apply.mjs),
// so nothing typed on a website ever reaches a worker as an instruction.
//
// The format is in starter/packs/README.md. loadPack() is the whole check of one pack, and assemble() builds the
// company that the setup conversation would build from it; scripts/packs.test.mjs runs both on every pack.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, parseDocument } from 'yaml';
import { HIDDEN, PERSONALITIES, RESERVED, SYMBOLS } from './seed-apply.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const STARTER = join(here, '..', 'starter');
export const PACKS_DIR = join(STARTER, 'packs');
export const PACK_FILE = 'pack.yaml';
export const PACK_ID = /^[a-z][a-z0-9-]{1,40}$/;
const KEY = /^[a-z][a-z0-9-]{1,30}$/;
export const REPO_KINDS = new Set(['new', 'existing', 'none']);
/** What the manager fills in a pack's dossiers, charters and lessons, as {{name}}. Nothing else may look like one. */
export const PLACEHOLDERS = ['lead_id', 'lead_name', 'title', 'monogram', 'project_name', 'repo', 'repo_name', 'machine'];
const SECTIONS = ['## Personality', '## Role', '## Authority', '## Automations', '## Escalation'];

// Text in a pack becomes the instructions of workers with full access. What it may contain is a short list.
const TEXT = new Set(['.md', '.yaml', '.yml', '.html', '.css', '.js', '.mjs', '.json', '.txt', '.svg', '.gitignore', '']);
const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.ico']);
const LINK = /\b(https?|ftp):\/\/(?!(127\.0\.0\.1|localhost)(?![\w.-]))/i;
const SECRET = /(sk-ant-|ghp_[A-Za-z0-9]|github_pat_|xox[bp]-|AKIA[0-9A-Z]{12}|-----BEGIN [A-Z ]*PRIVATE KEY)/;
const PIPE_SHELL = /\b(curl|wget)\b[^\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/;
const SUDO = /(^|[\s`;(|&])sudo\s/m;
const GLOBAL_INSTALL = /\b(npm|pnpm|yarn)\s+(i|install|add)\s+(-g|--global)\b|\bpip3?\s+install\b|\bapt(-get)?\s+install\b|\bbrew\s+install\b/;
const MAX_FILE = 200 * 1024;
const MAX_TOTAL = 2 * 1024 * 1024;

export class PackError extends Error {}

/** The ids of the packs in an engine, sorted. A folder without pack.yaml is not a pack. */
export function packIds(dir = PACKS_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((e) => PACK_ID.test(e) && statSync(join(dir, e)).isDirectory() && existsSync(join(dir, e, PACK_FILE))).sort();
}

function files(dir, base = dir) {
  const out = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) throw new PackError(`${relative(base, p)}: a symbolic link`);
    if (st.isDirectory()) out.push(...files(p, base));
    else if (st.isFile()) out.push(p);
    else throw new PackError(`${relative(base, p)}: not a regular file`);
  }
  return out;
}

// {{x}}, but not GitHub Actions' ${{ x }}.
const PLACEHOLDER = /(?<!\$)\{\{\s*([^}]*?)\s*\}\}/g;

/** {{x}} in a text: every one must be a known placeholder. */
export function placeholdersIn(text) {
  return [...text.matchAll(PLACEHOLDER)].map((m) => m[1]);
}

/** A pack's text with its placeholders filled. Every placeholder in the text must get a value. */
export function fill(text, values) {
  return text.replace(PLACEHOLDER, (all, k) => {
    if (!PLACEHOLDERS.includes(k)) throw new PackError(`unknown placeholder {{${k}}}`);
    if (values[k] == null) throw new PackError(`no value for {{${k}}}`);
    return String(values[k]);
  });
}

function text(v, where, max) {
  if (typeof v !== 'string' || !v.trim() || v.length > max || v.includes('\n') || HIDDEN.test(v) || LINK.test(v)) throw new PackError(`${where}: up to ${max} characters of plain text`);
  return v.trim();
}

/** One pack, checked in full; returns { id, dir, meta, teams }. Anything outside the format is refused. */
export function loadPack(id, dir = PACKS_DIR) {
  if (typeof id !== 'string' || !PACK_ID.test(id)) throw new PackError('the pack id is not valid');
  const root = join(dir, id);
  if (!existsSync(join(root, PACK_FILE)) || lstatSync(root).isSymbolicLink()) throw new PackError(`no pack "${id}" in this engine`);
  const all = files(root);
  let total = 0;
  for (const f of all) {
    const rel = relative(root, f);
    const size = statSync(f).size;
    total += size;
    if (size > MAX_FILE) throw new PackError(`${rel}: larger than ${MAX_FILE / 1024} KB`);
    const ext = extname(f).toLowerCase() || (rel.endsWith('.gitignore') ? '.gitignore' : '');
    if (IMAGE.has(ext)) { if (!rel.startsWith('template/')) throw new PackError(`${rel}: images belong in template/`); continue; }
    if (!TEXT.has(ext)) throw new PackError(`${rel}: this kind of file is not allowed in a pack`);
    const t = readFileSync(f, 'utf8');
    if (HIDDEN.test(t.replace(/[\n\t]/g, ''))) throw new PackError(`${rel}: hidden characters`);
    if (LINK.test(t)) throw new PackError(`${rel}: a link outside this machine`);
    if (SECRET.test(t)) throw new PackError(`${rel}: looks like a secret`);
    if (PIPE_SHELL.test(t) || SUDO.test(t) || GLOBAL_INSTALL.test(t)) throw new PackError(`${rel}: an install or root command`);
    const found = placeholdersIn(t);
    // Only what the manager fills in when copying; skills and the template are copied as they are.
    if (found.length && !/^(identities|projects|memory)\//.test(rel)) throw new PackError(`${rel}: placeholders belong in identities/, projects/ and memory/ only`);
    for (const p of found) if (!PLACEHOLDERS.includes(p)) throw new PackError(`${rel}: unknown placeholder {{${p}}}`);
  }
  if (total > MAX_TOTAL) throw new PackError(`the pack is larger than ${MAX_TOTAL / 1024 / 1024} MB`);

  let meta;
  try { meta = parse(readFileSync(join(root, PACK_FILE), 'utf8')); } catch (e) { throw new PackError(`${PACK_FILE}: ${e.message}`); }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new PackError(`${PACK_FILE}: not a mapping`);
  const known = ['version', 'id', 'summary', 'tested', 'manager', 'teams', 'first_week'];
  for (const k of Object.keys(meta)) if (!known.includes(k)) throw new PackError(`${PACK_FILE}: unknown field ${k}`);
  if (meta.version !== 1) throw new PackError(`${PACK_FILE}: version must be 1`);
  if (meta.id !== id) throw new PackError(`${PACK_FILE}: id must be the folder name, "${id}"`);
  text(meta.summary, 'summary', 200);
  if (meta.tested != null && !(typeof meta.tested === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(meta.tested))) throw new PackError('tested: a date, YYYY-MM-DD, or empty');
  if (!meta.manager || !PERSONALITIES.has(meta.manager.personality) || Object.keys(meta.manager).some((k) => k !== 'personality')) throw new PackError('manager: only personality, from the list');

  const starterSkills = new Set(readdirSync(join(STARTER, 'company', 'skills')));
  if (!Array.isArray(meta.teams) || meta.teams.length < 1 || meta.teams.length > 6) throw new PackError('teams: one to six');
  const keys = new Set(); const skills = new Set();
  for (const [i, t] of meta.teams.entries()) {
    const w = `teams[${i}]`;
    for (const k of Object.keys(t ?? {})) if (!['key', 'symbol', 'personality', 'repo', 'skills'].includes(k)) throw new PackError(`${w}: unknown field ${k}`);
    if (typeof t.key !== 'string' || !KEY.test(t.key) || RESERVED.has(t.key) || keys.has(t.key)) throw new PackError(`${w}.key: not allowed`);
    keys.add(t.key);
    if (!SYMBOLS.has(t.symbol)) throw new PackError(`${w}.symbol: not one of the app's icons`);
    if (!PERSONALITIES.has(t.personality)) throw new PackError(`${w}.personality: not from the list`);
    if (!REPO_KINDS.has(t.repo)) throw new PackError(`${w}.repo: new, existing or none`);
    const dossier = join(root, 'identities', `${t.key}.md`);
    if (!existsSync(dossier)) throw new PackError(`identities/${t.key}.md is missing`);
    const lines = readFileSync(dossier, 'utf8').split('\n');
    if (!/^# \{\{lead_name\}\} · \{\{title\}\}$/.test(lines[0])) throw new PackError(`identities/${t.key}.md: the first line is "# {{lead_name}} · {{title}}"`);
    for (const h of SECTIONS) if (!lines.includes(h)) throw new PackError(`identities/${t.key}.md: missing section "${h}"`);
    const charter = join(root, 'projects', `${t.key}.md`);
    if (t.repo === 'none') {
      if (existsSync(charter)) throw new PackError(`projects/${t.key}.md: a team without a repository has no charter`);
      if (existsSync(join(root, 'memory', t.key))) throw new PackError(`memory/${t.key}: lessons of a team without a repository go in its dossier`);
    } else {
      if (!existsSync(charter)) throw new PackError(`projects/${t.key}.md is missing`);
      const c = readFileSync(charter, 'utf8');
      const fm = /^---\n([\s\S]*?)\n---\n/.exec(c);
      if (!fm) throw new PackError(`projects/${t.key}.md: no frontmatter`);
      const f = parse(fill(fm[1], sample(t.key)));
      if (f.project !== t.key) throw new PackError(`projects/${t.key}.md: project must be "${t.key}"`);
      for (const [k, v] of [['repo', '{{repo}}'], ['ceo', '{{lead_id}}'], ['machine', '{{machine}}']]) {
        if (!new RegExp(`^${k}: ${v.replace(/[{}]/g, '\\$&')}\\s*(#.*)?$`, 'm').test(fm[1])) throw new PackError(`projects/${t.key}.md: ${k} must be ${v}`);
      }
      if (Array.isArray(f.grants) ? f.grants.length : true) throw new PackError(`projects/${t.key}.md: grants must be []`);
      const mem = join(root, 'memory', t.key);
      if (existsSync(mem) && !existsSync(join(mem, 'INDEX.md'))) throw new PackError(`memory/${t.key}: missing INDEX.md`);
    }
    const template = join(root, 'template', t.key);
    if (t.repo === 'new') {
      if (!existsSync(join(template, 'README.md'))) throw new PackError(`template/${t.key}/README.md is missing`);
      const wf = join(template, '.github', 'workflows');
      const jobs = existsSync(wf) ? readdirSync(wf).filter((e) => /\.ya?ml$/.test(e)).flatMap((e) => {
        const y = parse(readFileSync(join(wf, e), 'utf8'));
        return Object.entries(y?.jobs ?? {}).map(([jid, j]) => j?.name ?? jid);
      }) : [];
      if (!jobs.length) throw new PackError(`template/${t.key}: no CI workflow in .github/workflows`);
      const f = parse(fill(/^---\n([\s\S]*?)\n---\n/.exec(readFileSync(charter, 'utf8'))[1], sample(t.key)));
      if (!jobs.includes(f.ci_check)) throw new PackError(`projects/${t.key}.md: ci_check "${f.ci_check}" is not a job of the template's CI (${jobs.join(', ')})`);
    } else if (existsSync(template)) throw new PackError(`template/${t.key}: only a team with repo: new has a template`);
    for (const s of t.skills ?? []) {
      if (typeof s !== 'string' || !KEY.test(s) || starterSkills.has(s)) throw new PackError(`${w}.skills: "${s}" is not allowed (a starter skill has that name)`);
      const sk = join(root, 'skills', s, 'SKILL.md');
      if (!existsSync(sk)) throw new PackError(`skills/${s}/SKILL.md is missing`);
      const fm = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(sk, 'utf8'));
      const f = fm ? parse(fm[1]) : null;
      if (f?.name !== s || !f?.description) throw new PackError(`skills/${s}/SKILL.md: name must be "${s}", with a description`);
      skills.add(s);
    }
  }
  for (const d of ['identities', 'projects', 'memory', 'template', 'skills']) {
    if (!existsSync(join(root, d))) continue;
    for (const e of readdirSync(join(root, d))) {
      const k = e.replace(/\.md$/, '');
      if (d === 'skills' ? !skills.has(e) : !keys.has(k)) throw new PackError(`${d}/${e}: no team or skill in ${PACK_FILE} uses it`);
    }
  }
  for (const e of readdirSync(root)) {
    if (![PACK_FILE, 'README.md', 'identities', 'projects', 'memory', 'template', 'skills'].includes(e)) throw new PackError(`${e}: not part of the pack format`);
  }

  if (!Array.isArray(meta.first_week) || meta.first_week.length < 1 || meta.first_week.length > 8) throw new PackError('first_week: one to eight items');
  for (const [i, it] of meta.first_week.entries()) {
    for (const k of Object.keys(it ?? {})) if (!['team', 'task', 'done_when'].includes(k)) throw new PackError(`first_week[${i}]: unknown field ${k}`);
    if (!keys.has(it.team)) throw new PackError(`first_week[${i}].team: not a team of the pack`);
    text(it.task, `first_week[${i}].task`, 160);
    text(it.done_when, `first_week[${i}].done_when`, 200);
  }
  if (meta.teams.find((t) => t.key === meta.first_week[0].team).repo === 'none') throw new PackError('first_week[0]: the demo is the first item, and needs a team with a repository');
  return { id, dir: root, meta, teams: meta.teams };
}

/** The values a test fills a pack with. */
function sample(key) {
  return { lead_id: 'lead', lead_name: 'Lead', title: 'Team lead', monogram: 'רא', project_name: key, repo: `example-user/${key}`, repo_name: key, machine: 'srv1' };
}

const TEST_LEADS = [['aviv', 'Aviv', 'male', 'אב'], ['shaked', 'Shaked', 'female', 'שק'], ['oren', 'Oren', 'male', 'אר'],
  ['hadas', 'Hadas', 'female', 'הד'], ['yuval', 'Yuval', 'male', 'יו'], ['noga', 'Noga', 'female', 'נג']];

/**
 * The company the setup conversation builds from a pack (skills/setup, "The ready-made company"), in `home`, a copy of
 * the starter kit: org.yaml finished, a dossier per lead, a charter per project, the pack's skills, the lessons under
 * memory/projects/<key>/ and the first-week plan beside them. The engine's tests run `company check` on it.
 */
export function assemble(pack, home, { owner = 'Dana', timezone = 'Asia/Jerusalem', machine = 'srv1', repoOwner = 'example-user' } = {}) {
  const company = join(home, 'company');
  const orgFile = join(company, 'org.yaml');
  const doc = parseDocument(readFileSync(orgFile, 'utf8'));
  doc.delete('setup');
  doc.set('owner_name', owner);
  doc.set('timezone', timezone);
  doc.set('machines', [machine]);
  const managerId = doc.get('manager');
  const manager = doc.get('identities').items.find((it) => it.get('id') === managerId);
  manager.set('name', 'Noam'); manager.set('monogram', 'נו'); manager.set('home', machine);
  const projects = []; const indexRows = [];
  pack.teams.forEach((t, i) => {
    const [id, name, gender, monogram] = TEST_LEADS[i];
    const hasRepo = t.repo !== 'none';
    const values = { lead_id: id, lead_name: name, title: `${t.key} lead`, monogram, project_name: t.key,
      repo: `${repoOwner}/${t.key}`, repo_name: t.key, machine };
    doc.get('teams').add(doc.createNode({ id: t.key, name: t.key, kind: hasRepo ? 'project' : 'permanent', ...(hasRepo ? { project: t.key } : {}),
      symbol: t.symbol, lead: id, members: [], helpers: 'ephemeral' }));
    doc.get('identities').add(doc.createNode({ id, name, gender, title: values.title, symbol: t.symbol, monogram, team: t.key,
      reports_to: managerId, kind: hasRepo ? 'project' : 'permanent', lifecycle: 'always-on', home: machine,
      may_open: hasRepo ? ['task'] : [], memory_domain: hasRepo ? `projects/${t.key}` : 'company', grants: [], automations: [] }));
    writeFileSync(join(company, 'identities', `${id}.md`), fill(readFileSync(join(pack.dir, 'identities', `${t.key}.md`), 'utf8'), values));
    if (hasRepo) {
      projects.push({ id: t.key, name: t.key, status: 'active', team: t.key });
      mkdirSync(join(company, 'projects'), { recursive: true });
      writeFileSync(join(company, 'projects', `${t.key}.md`), fill(readFileSync(join(pack.dir, 'projects', `${t.key}.md`), 'utf8'), values));
      const mem = join(home, 'memory', 'projects', t.key);
      mkdirSync(mem, { recursive: true });
      const src = join(pack.dir, 'memory', t.key);
      if (existsSync(src)) for (const f of readdirSync(src)) writeFileSync(join(mem, f), fill(readFileSync(join(src, f), 'utf8'), values));
      else writeFileSync(join(mem, 'INDEX.md'), `# ${t.key}\n\n| File | What is in it |\n|---|---|\n`);
      writeFileSync(join(mem, 'first-week.md'), firstWeek(pack, t.key));
      const idx = readFileSync(join(mem, 'INDEX.md'), 'utf8');
      if (!idx.includes('(first-week.md)')) writeFileSync(join(mem, 'INDEX.md'), `${idx.trimEnd()}\n| [first-week.md](first-week.md) | The first week's plan of the ready-made company |\n`);
      indexRows.push(`| [${t.key}](${t.key}/INDEX.md) | ${t.key} |`);
    }
    for (const s of t.skills ?? []) cpSync(join(pack.dir, 'skills', s), join(company, 'skills', s), { recursive: true });
  });
  doc.set('projects', projects);
  writeFileSync(orgFile, doc.toString({ lineWidth: 0 }));
  const projIndex = join(home, 'memory', 'projects', 'INDEX.md');
  writeFileSync(projIndex, `${readFileSync(projIndex, 'utf8').trimEnd()}\n${indexRows.join('\n')}\n`);
}

/** memory/projects/<key>/first-week.md: the plan, in order, for the lead of that team (the whole plan, its items marked). */
export function firstWeek(pack, key) {
  const lines = ['# The first week', '', `From the ready-made company "${pack.id}". The items of this team are marked; the others belong to the teams named.`, ''];
  pack.meta.first_week.forEach((it, i) => {
    lines.push(`${i + 1}. ${it.team === key ? '**' : ''}${it.task}${it.team === key ? '**' : ''} (team: ${it.team})`, `   Done when: ${it.done_when}`);
  });
  return `${lines.join('\n')}\n`;
}
