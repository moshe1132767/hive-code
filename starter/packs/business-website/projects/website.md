---
project: website
status: active
repo: {{repo}}
machine: {{machine}}
checkouts:
  - name: {{repo_name}}
    path: ~/projects/{{repo_name}}
    default_branch: main
    repo: {{repo}}
worktree_dir: .worktrees
commands:
  test: npm test
  preview: npm run preview
  build: npm run build
  ci: npm test && npm run build   # what the template's CI runs; the merge check where there is no GitHub
ceo: {{lead_id}}
model: strongest
review: independent
ci: required
ci_check: site-checks
merge: worker-squash
deploy: owner-go
night_weight: 1
deviations: []
monitoring: []               # the lead adds a probe of the live address, by a pull request, once the site is live
grants: []
---

# The website charter

The team lead: [{{lead_name}}](../identities/{{lead_id}}.md). The ready-made company "business-website".

## What the project is

The business's website: plain HTML and CSS from the template, with no dependencies. What it says about the business is in `docs/content.md`, and every fact there came from the owner.

## Way of working

Per the default charter in `company/company.md`, and the skill `business-website`.

## Deploy

- **How:** the workflow `pages.yml` (a manual run) publishes `main` to GitHub Pages. Run it only after GO: `gh workflow run pages.yml`.
- **The first time:** Pages is turned on once, after GO, by the steps in the skill `business-website` ("Going live").
- **Rollback:** revert the change on `main` by a pull request, and run `pages.yml` again. About two minutes.
- **Address:** none until the site is live. Then the address `gh api repos/{{repo}}/pages --jq .html_url` prints.

## Commands

| What | Command |
|---|---|
| Tests | `npm test` |
| Preview | `npm run preview`, then open 127.0.0.1:8080 in the browser |
| What gets published | `npm run build`, into `_site/` |
