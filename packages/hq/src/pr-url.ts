// What a PR link names, whichever forge it is on: GitHub (`https://github.com/<owner>/<name>/pull/<n>`) or the local
// forge of a company with no GitHub (forge.ts: `<origin>/hq/forge/local/<name>/pull/<n>?k=<capability>`). No imports:
// task-prs.ts, awaiting.ts and forge.ts all read links with it.

/** The owner part of every repo of a local company: `local/<name>`. */
export const LOCAL_OWNER = 'local';

export const isLocalRepo = (repo: unknown): repo is string => typeof repo === 'string'
  && /^local\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(repo) && !repo.endsWith('.git');

/** A forge link: `…/forge/local/<name>/pull/<n>` (or `/issues/<n>`), whatever is before it and after it. */
export function parseForgeUrl(url: unknown): { repo: string; kind: 'pull' | 'issues'; number: number } | null {
  if (typeof url !== 'string') return null;
  const m = /\/forge\/(local\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})\/(pull|issues)\/(\d+)(?:[/?#]|$)/.exec(url);
  return m ? { repo: m[1]!, kind: m[2] as 'pull' | 'issues', number: Number(m[3]) } : null;
}

/** The repo and number of a PR link on either forge; null for anything else. */
export function prRef(url: unknown): { repo: string; number: number } | null {
  const local = parseForgeUrl(url);
  if (local) return local.kind === 'pull' ? { repo: local.repo, number: local.number } : null;
  const m = typeof url === 'string' ? /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\b/.exec(url.trim()) : null;
  return m ? { repo: m[1]!, number: Number(m[2]) } : null;
}
