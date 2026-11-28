# Architecture

Hive Code is one long-running process (`hq`) plus one small process per worker session, on a Linux server you own. The company itself (roles, rules, memory) lives in a separate git repository that the workers read and change through pull requests.

```mermaid
flowchart TB
  app["App: Android, or any browser"]
  subgraph server["Your server"]
    caddy["Caddy: the web app, and HTTPS on your own domain"]
    hq["hq: state, messages, scheduling, API"]
    db[("SQLite")]
    subgraph shift["One per worker session"]
      host["shift-host"]
      claude["claude (Claude Code)"]
      mcp["MCP server: company"]
      hooks["hooks"]
    end
    home[("~/company: contract and memory (git)")]
    repos[("Project worktrees")]
  end
  gh["GitHub: pull requests, reviews, CI"]

  app -- "HTTPS + WebSocket" --> caddy --> hq
  hq --- db
  hq -- "unix socket" --> host
  host -- "stream-json over stdio" --> claude
  claude --- mcp
  claude --- hooks
  mcp -- "tell, ask, remember, status" --> hq
  hq --- home
  claude --- repos
  claude --> gh
```

## Components

| Package | What it does |
|---|---|
| `packages/hq` | The central process. Stores everything in SQLite (WAL), delivers messages between you and the workers, schedules tasks and shifts, watches for stuck or dead sessions, runs probes, and serves the API. It is a single process, so there are fewer moving parts. Caddy in front of it serves the web app and passes the API through. |
| `packages/shift-host` | A small process per worker session. It owns the `claude` process's stdin and stdout, writes every event to a durable log, and outlives restarts of `hq`. |
| `packages/adapter` | The only module that knows how Claude Code is started and how its output looks. When Claude Code changes, this is the one place that changes. `adapter/contract.yaml` lists every Claude Code behaviour we rely on, each with a canary check. |
| `packages/mcp-company` | The `company` MCP server that every worker gets. It is how a worker talks to you and to other workers (`tell`, `ask`), saves knowledge (`remember`, `recall`), reports progress (`status`) and asks for approval (`request_go`). |
| `packages/hooks` | Claude Code hooks. They keep workers out of the checkouts `hq` runs from, stop a merge that has no approving review, and write tool events to a spool that `hq` reads. |
| `packages/app` | The app, in Flutter, for Android and the web. |
| `packages/shared` | Types and helpers shared by the TypeScript packages. |
| `starter/` | The files a new company starts from: the contract (`company/`) and the memory (`memory/`). |
| `scripts/` | The installer, `company` CLI, release, update, backup and diagnostics. |

## The company repository

Your company is plain files in `~/company`, versioned with git:

- `company/company.md`: the principles and the default way every project works.
- `company/org.yaml`: teams, identities and automations. Anything that runs on its own is listed here and can be turned off.
- `company/identities/`: one file per permanent role, with its personality and responsibilities.
- `company/projects/`: one charter per project: the repository, the commands to install, test and build, the CI check that must pass, and any exceptions to the defaults.
- `company/skills/`: shared procedures, such as how to review a pull request and how to ship.
- `memory/`: decisions, lessons and facts that every worker can recall.

Workers change these files through pull requests, like code. The only exception is short running logs (what is open, what was done), which go in directly.

## A task, end to end

1. You write to the manager. The manager opens a task and picks a worker.
2. `hq` creates a branch and a git worktree for the task in the project's checkout, and starts a shift: a `shift-host` with a `claude` process inside it.
3. The worker works in its worktree, runs the project's tests and opens a pull request.
4. A reviewer session with no edit tools and a clean context reviews the pull request. One full review, fixes, and one narrow review of the fixes.
5. With an approving review and a green CI check, the worker merges. A hook refuses the merge otherwise.
6. Deploying to production waits for your GO.
7. The worker writes a handoff, reports the result, and the shift ends. `hq` keeps any uncommitted work and removes the worktree.

## Shifts and memory

A worker outlives its sessions. When a session ends (the task is done, the context is full, or the machine restarted), the worker writes a handoff, and the next shift starts from it together with the worker's file and the project's memory. `hq` notices sessions that stop responding and restarts them.

## More than one machine

Additional machines can join as worker hosts. They run shifts only; `hq` stays on the main server and sends them work over SSH.

## A company with no GitHub

A hosted company has no GitHub account at all (`hq.config.json` `git.mode: local`, from `install.sh --git local`). Its owner connects only Claude. hq is then the company's forge (`packages/hq/src/forge.ts`):

- **Repos.** Each repo is a bare repository under `~/forge/<name>.git`, called `local/<name>`, with its checkout in `~/projects/<name>`. The contract's repo is `local/company`, which is COMPANY_HOME's `origin`. A new company starts with `local/workspace`, the project of every team that needs a repository. Since `origin` is a real git remote, worktrees, `git fetch origin` and `git push` work as they do with GitHub.
- **PRs and reviews.** A PR is a pushed branch with a title and a body. Its comments carry the reviews, in the same `reviewed: <sha>` / `**Decision: approve**` shape that the merge gate reads on GitHub (`verdictFor`, `packages/shared/src/review-verdict.ts`).
- **CI.** The check is the charter's CI command (`commands.ci`, or else `install` then `test`). hq runs it on the PR's head commit, in a clean worktree. For `local/company` the check is the contract check. A charter with no such command, or with `ci: none`, has no check, and the review is the gate.
- **Merging.** The merge is a squash onto main, done by hq in the bare repo. It is refused without an approve on the head commit and a green check, exactly as `gh pr merge` is. A merged contract PR is fast-forwarded into COMPANY_HOME at once.
- **Tickets and links.** `open_ticket` and the night queue read the forge's tickets. A PR link opens a read-only page at `<origin>/hq/forge/local/<name>/pull/<n>?k=…`, where the `k` is the link's own capability.
- **How workers use it.** Workers run `company pr create|view|diff|comment|checks|merge|list|close`, `company issue …` and `company repo create|list` (`scripts/company-forge.mjs`), over `hq.sock`. A hook refuses `gh` and points to the local command instead.
- **Backups.** The daily backup bundles every forge repo next to `hq.db` and the company bundle.

