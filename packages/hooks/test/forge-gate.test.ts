import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkLocalGh, ghCalls, gitModeAt } from '../src/index.ts';

const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });

test('ghCalls: every gh the command runs, behind wrappers, chains and shells; not a mention', () => {
  assert.deepEqual(ghCalls('gh pr create --title x'), ['pr']);
  assert.deepEqual(ghCalls('cd /w && GH_REPO=o/r gh pr merge 3 --squash'), ['pr']);
  assert.deepEqual(ghCalls('git push -u origin b; timeout 30 gh issue list'), ['issue']);
  assert.deepEqual(ghCalls("bash -c 'gh api user'"), ['api']);
  assert.deepEqual(ghCalls('echo "use gh pr create"; ls gh'), []);
  assert.deepEqual(ghCalls('company pr merge 3'), []);
});

test('in a local company every gh is refused with the local way; in a GitHub company nothing changes', () => {
  const local = () => 'local' as const;
  const github = () => 'github' as const;
  assert.match(checkLocalGh(bash('gh pr merge 3 --squash'), '/x', local)!, /no GitHub.*company pr create\|view\|diff\|comment\|checks\|merge/);
  assert.match(checkLocalGh(bash('gh issue create -t x'), '/x', local)!, /open_ticket/);
  assert.match(checkLocalGh(bash('gh auth login'), '/x', local)!, /`gh auth` blocked/);
  assert.equal(checkLocalGh(bash('company pr merge 3'), '/x', local), null);
  assert.equal(checkLocalGh(bash('gh pr merge 3'), '/x', github), null);
  assert.equal(checkLocalGh({ tool_name: 'Read', tool_input: { file_path: 'gh' } }, '/x', local), null);
});

test('gitModeAt: hq.config.json git.mode, anything else is GitHub', () => {
  const dir = mkdtempSync(join(tmpdir(), 'forge-gate-'));
  assert.equal(gitModeAt(dir), 'github');
  writeFileSync(join(dir, 'hq.config.json'), JSON.stringify({ git: { mode: 'local' } }));
  assert.equal(gitModeAt(dir), 'local');
  writeFileSync(join(dir, 'hq.config.json'), '{not json');
  assert.equal(gitModeAt(dir), 'github');
});
