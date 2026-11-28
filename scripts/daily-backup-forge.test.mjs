// A company with no GitHub: the daily backup also bundles every repo of hq's forge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { dailyBackup, forgeRepos } from './daily-backup.mjs';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env, encoding: 'utf8' }).trim();

test('forge repos are bundled in a local company, and nothing changes for a GitHub one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'backup-forge-'));
  try {
    const state = join(dir, 'state'), company = join(dir, 'company'), forge = join(dir, 'forge');
    mkdirSync(state); mkdirSync(company); mkdirSync(forge);
    new Database(join(state, 'hq.db')).close();
    git(company, 'init', '-q', '-b', 'main'); writeFileSync(join(company, 'a.md'), 'a\n'); git(company, 'add', '.'); git(company, 'commit', '-qm', 'a');
    git(forge, 'init', '-q', '--bare', '-b', 'main', 'workspace.git');
    git(forge, 'init', '-q', '--bare', '-b', 'main', 'empty.git');
    git(dir, 'clone', '-q', join(forge, 'workspace.git'), 'ws');
    writeFileSync(join(dir, 'ws', 'r.md'), 'r\n'); git(join(dir, 'ws'), 'add', '.'); git(join(dir, 'ws'), 'commit', '-qm', 'r'); git(join(dir, 'ws'), 'push', '-q', 'origin', 'main');
    assert.deepEqual(forgeRepos(state), [], 'no config: GitHub, no forge');
    const plain = await dailyBackup(state, company, new Date('2026-11-28T03:00:00Z'), { freeBytes: () => 1e12 });
    assert.equal(existsSync(join(plain, 'forge')), false);
    writeFileSync(join(state, 'hq.config.json'), JSON.stringify({ git: { mode: 'local', forgeDir: forge } }));
    assert.deepEqual(forgeRepos(state), [join(forge, 'empty.git'), join(forge, 'workspace.git')]);
    const out = await dailyBackup(state, company, new Date('2026-11-28T04:00:00Z'), { freeBytes: () => 1e12 });
    assert.deepEqual(readdirSync(join(out, 'forge')), ['workspace.bundle'], 'an empty repo has nothing to bundle');
    git(dir, 'clone', '-q', join(out, 'forge', 'workspace.bundle'), 'restored');
    assert.equal(git(join(dir, 'restored'), 'show', 'HEAD:r.md'), 'r');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
