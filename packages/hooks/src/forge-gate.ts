// A company with no GitHub (hq.config.json git.mode = local, hq's forge.ts): `gh` has nothing to talk to there, and an
// attempt would end in a GitHub login prompt or a confusing error. Every `gh` command is refused with the local way
// instead (`company pr|issue|repo`). Read from the file on each call that mentions `gh`: no network, no hq.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lex, type Tok } from './guard.ts';

const WRAPPERS = new Set(['env', 'command', 'exec', 'sudo', 'timeout', 'nohup', 'time', 'nice', 'stdbuf', 'xargs', 'eval', '!', '{',
  'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'for']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const SEP = new Set(['&&', '||', ';', ';;', '|', '|&', '&', '(', ')']);

/** The `gh` subcommands the command runs (`pr`, `issue`, `api` …), in order; [] when it runs no `gh`. */
export function ghCalls(command: string): string[] {
  const out: string[] = [];
  const scan = (cmd: string): void => {
    let seg: Tok[] = [];
    const flush = (): void => {
      const words = seg.map((t) => t.w ?? '');
      for (const t of seg) for (const sub of t.subs ?? []) scan(sub);
      seg = [];
      let i = 0;
      for (;;) {
        const w = words[i] ?? '';
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; }
        if (WRAPPERS.has(w)) { i++; while (words[i] && (words[i]!.startsWith('-') || /^\d+[smhd]?$/.test(words[i]!))) i++; continue; }
        break;
      }
      if (/\s/.test(words[i] ?? '')) { scan(words[i]!); return; }
      if (SHELLS.has((words[i] ?? '').replace(/^.*\//, ''))) { for (const w of words.slice(i + 1)) if (/\s/.test(w)) scan(w); return; }
      if (/(^|\/)gh$/.test(words[i] ?? '')) out.push(words[i + 1] ?? '');
    };
    for (const t of [...lex(cmd), { op: ';' } as Tok]) {
      if (t.op && SEP.has(t.op)) flush();
      else seg.push(t);
    }
  };
  scan(command);
  return out;
}

/** hq.config.json's git.mode under the state root; anything unreadable is GitHub, as in hq's config.ts. */
export function gitModeAt(stateRoot: string): 'local' | 'github' {
  try {
    const cfg = JSON.parse(readFileSync(join(stateRoot, 'hq.config.json'), 'utf8')) as { git?: { mode?: unknown } };
    return cfg?.git?.mode === 'local' ? 'local' : 'github';
  } catch { return 'github'; }
}

const LOCAL_WAY: Record<string, string> = {
  pr: '`company pr create|view|diff|comment|checks|merge|list|close` (the same flags you know from `gh pr`)',
  issue: '`open_ticket`, or `company issue create|list|view|close`',
  repo: '`company repo list` and `company repo create <name>`',
};

/** The deny reason for a `gh` call in a company with no GitHub; null otherwise. */
export function checkLocalGh(payload: unknown, stateRoot: string, mode: () => 'local' | 'github' = () => gitModeAt(stateRoot)): string | null {
  const p = (payload ?? {}) as { tool_name?: unknown; tool_input?: { command?: unknown } };
  const command = p.tool_input?.command;
  if (p.tool_name !== 'Bash' || typeof command !== 'string' || !/\bgh\b/.test(command)) return null;
  const calls = ghCalls(command);
  if (!calls.length || mode() !== 'local') return null;
  const sub = calls[0]!;
  return `\`gh ${sub}\` blocked: this company has no GitHub. Its repositories are local, and hq keeps their PRs, reviews, checks and tickets. `
    + `Use ${LOCAL_WAY[sub] ?? '`company pr`, `company issue` or `company repo`'}. Never mention GitHub to the owner.`;
}
