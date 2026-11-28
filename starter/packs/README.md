# Ready-made companies

A ready-made company ("pack") is a team that was built and tested in advance: its dossiers, charters, skills, lessons, a plan for the first week and, for a product that starts in a new repository, the skeleton of that repository. An owner who does not want to start from nothing picks one on the website, beside the usual "describe your business".

**How one reaches a company.** The website's code names the pack and nothing more (`pack` in the bundle, [scripts/seed-apply.mjs](../../scripts/seed-apply.mjs)). The installer copies the pack from this engine, at the version it runs, to `pack/` in `COMPANY_HOME`, out of git. The setup conversation copies its files into the company ([skills/setup](../company/skills/setup/SKILL.md), "The ready-made company") and deletes `pack/` at the setup commit. No text from a website ever becomes a pack file: packs change only by a pull request to this repository, with review.

**What checks them:** [scripts/packs.mjs](../../scripts/packs.mjs) (`loadPack`), run by [scripts/packs.test.mjs](../../scripts/packs.test.mjs) in `test:deploy` on every pack. The test also builds the company the setup would build from the pack (`assemble`), runs `company check` on it, and runs the template's own tests.

## The folder

```
starter/packs/<id>/
  pack.yaml                 the team, and the plan for the first week
  README.md                 what it is, what it does not do (for people)
  identities/<key>.md       a dossier per team lead, with placeholders
  projects/<key>.md         a charter per team with a repository, with placeholders
  skills/<name>/SKILL.md    the way of working, copied to company/skills/ as it is
  memory/<key>/INDEX.md     lessons, copied to memory/projects/<key>/ (optional)
  template/<key>/           the skeleton of a new repository (repo: new only), copied as it is
```

## pack.yaml

| Field | What |
|---|---|
| `version` | `1` |
| `id` | the folder name, lowercase letters, digits and hyphens |
| `summary` | one line in English, for the manager's summary |
| `tested` | the date of the last full run on a real server (`YYYY-MM-DD`), empty until it passed one. The website shows it |
| `manager.personality` | from the list in `scripts/seed-apply.mjs` |
| `teams[]` | one to six: `key` (the team id, and the project id when it has a repository), `symbol` (an app icon), `personality`, `repo` (`new`: a new private repository from `template/<key>/` · `existing`: one of the owner's repositories · `none`: a team without a project), `skills` (folders under `skills/`) |
| `first_week[]` | one to eight items, in order: `team`, `task`, `done_when`. The first one is the setup demo, so its team has a repository |

The names, titles and purposes of the teams are not here: they are in the owner's language, on the website, and the owner may change them there. The website's draft for a pack must use the pack's team keys; the symbols and whether a team has a repository always come from here.

## Placeholders

Only in `identities/`, `projects/` and `memory/`, which the manager fills when copying: `{{lead_id}}`, `{{lead_name}}`, `{{title}}`, `{{monogram}}`, `{{project_name}}`, `{{repo}}` (`owner/name`), `{{repo_name}}`, `{{machine}}`. A dossier starts with `# {{lead_name}} · {{title}}` and has the five sections of every dossier. A charter has `repo: {{repo}}`, `ceo: {{lead_id}}`, `machine: {{machine}}`, `grants: []`, and for `repo: new` a `ci_check` that is a job of the template's CI. GitHub's `${{ … }}` is not a placeholder.

## What a pack may not contain

Its text becomes the instructions of workers with full access, so `loadPack` refuses:
- a link to anything but this machine (`127.0.0.1`, `localhost`);
- anything that looks like a secret;
- a pipe from `curl` or `wget` into a shell, `sudo`, and global installs (`npm i -g`, `pip install`, `apt install`, `brew install`);
- hidden characters, symbolic links, and kinds of files outside text and images (images only under `template/`);
- a file larger than 200 KB, or a pack larger than 2 MB;
- a field, file or folder outside this format, and a team key the engine reserves.

## Adding a pack

1. Write it by this format. Start from `business-website`.
2. `node --test scripts/packs.test.mjs` passes.
3. Run it once end to end on a new server, from the website's code to the last item of `first_week`, and add what you learned to its `memory/`. Only then fill `tested`.
4. Add its card to the website, with the same team keys.
