// The review verdict on a PR's head commit (dir-0011): one rule for the hooks' `gh pr merge` gate (hooks merge.ts)
// and for hq's local merge (forge.ts, a company with no GitHub). Pure: the comments and reviews come from the caller.
export interface Dated { body?: string; createdAt?: string; submittedAt?: string }
export interface PrView { headRefOid?: string; comments?: Dated[]; reviews?: Dated[] }

const MARKER = /(?<![\w-])reviewed:[ \t]*([0-9a-f]{7,40})\b|ship-step-4:[ \t]*reviewed[ \t]+([0-9a-f]{7,40})\b/gi;
// The one narrow review (on the fixes of the full one), as the reviewer skill writes it. After it there is no further round:
// a regression it found is fixed with a test, and the author marks that commit `fixed-after-narrow: <sha>` (01/11/2026).
// Both only in the skill's exact shape: the heading on the comment's first line and `reviewed:` on its second, its decision
// `changes`; the mark a whole line of its own. A quoted template or a sentence that mentions them counts for nothing.
// Hebrew or English heading (t1541: worker instructions are English): `## סקירה מצומצמת` or `## Narrow review`.
const NARROW = /^##[ \t]*(?:סקירה מצומצמת(?![\u0590-\u05ff])|narrow review\b)[^\n]*\nreviewed:[ \t]*[0-9a-f]{7,40}[ \t]*\n/i;
const FIXED = /^[ \t]*`?fixed-after-narrow:[ \t]*([0-9a-f]{7,40})`?[ \t]*$/gim;
// A whole line only: a `changes` comment that quotes the string inside a sentence must not pass.
// `**החלטה: approve**` or `**Decision: approve**`.
const DECISION = /^\*\*(?:החלטה|decision): (approve|changes)\*\*[ \t]*$/im;

/** The verdict of the latest comment/review that names `oid`: 'approve', 'changes', or null when none does. */
export function verdictFor(view: PrView): 'approve' | 'changes' | null {
  const oid = (view.headRefOid ?? '').toLowerCase();
  if (!oid) return null;
  const items = [...(view.comments ?? []), ...(view.reviews ?? [])]
    .map((x, n) => ({ body: x.body ?? '', t: x.createdAt ?? x.submittedAt ?? '', n }))
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.n - b.n));
  let verdict: 'approve' | 'changes' | null = null;
  let narrow = false; // a narrow review was posted before this item
  for (const it of items) {
    for (const m of it.body.matchAll(MARKER)) {
      const sha = (m[1] ?? m[2] ?? '').toLowerCase();
      if (!oid.startsWith(sha)) continue;
      if (m[2]) { verdict = 'approve'; continue; } // the lumo mark: written only once the findings are closed
      const d = DECISION.exec(it.body.replace(/\r/g, '').slice(m.index! + m[0].length));
      verdict = d && d[1]!.toLowerCase() === 'approve' ? 'approve' : 'changes';
    }
    const body = it.body.replace(/\r/g, '').trimStart();
    // A fix after a narrow review that asked for changes; before one it counts for nothing.
    if (narrow) for (const m of body.matchAll(FIXED)) if (oid.startsWith(m[1]!.toLowerCase())) verdict = 'approve';
    if (NARROW.test(body) && DECISION.exec(body)?.[1]!.toLowerCase() === 'changes') narrow = true;
  }
  return verdict;
}

