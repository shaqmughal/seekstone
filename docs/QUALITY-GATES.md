# Quality gates

This page lists every check a change to `main` has to get past, what each one guards, and how the factory turns a Linear ticket into a PR under the same rules. The workflow files and scripts named here are the source of truth. If this page and a workflow disagree, the workflow wins and this page needs a fix.

## Required checks

The `main protection (SHA-516)` ruleset blocks a merge until these pass, on a branch that is up to date with `main`:

| Check | Workflow | What it guards |
| --- | --- | --- |
| `test (ubuntu-latest)`, `test (macos-latest)`, `test (windows-latest)` | `ci.yml` | Build, typecheck, `npm test` and lint on all three OSes. The Linux leg runs the extra gates below. |
| `changeset check` | `ci.yml` | A PR touching `packages/server/src/` or `package.json` has a changeset, every changeset names only `seekstone`, and `changeset version` dry-runs cleanly. |
| `Analyze (javascript-typescript)` | `codeql.yml` | CodeQL static analysis. |
| `CodSpeed Performance Analysis` | `codspeed.yml` | No speed regression on the server's hot paths (see [Speed](#speed)). |
| `quality rules` | `quality.yml` | No weakened tests and no committed `node_modules`; for `factory` PRs, the scope lock and size limit (see [Quality rules](#quality-rules)). |
| `flaky check (ubuntu-latest)`, `(macos-latest)`, `(windows-latest)` | `quality.yml` | Every test file the PR adds or changes passes 10 runs in a row on each OS. |
| `failing test first` | `quality.yml` | Runs only on PRs labelled both `factory` and `bug`; otherwise it is skipped, which counts as passing. |
| `review gate` | `review-gate.yml` | CodeRabbit has approved the code that would merge (see [The review gate](#the-review-gate)). |

The ruleset also requires every review thread to be resolved before a merge. It doesn't require an approving review from a person; the maintainer's merge is that review.

Until the ruleset is updated (SHA-569), `review gate` runs on every PR but is not yet required, and unresolved threads don't block. The update adds `review gate` to the required checks and turns on `required_review_thread_resolution`, once the gate has passed on a real PR.

### The review gate

CodeRabbit's own `CodeRabbit` check reports success whenever a review finishes, whatever it found, so it can't block anything. With `auto_approvals` on in `.coderabbit.yaml`, CodeRabbit requests changes while any actionable finding is open and approves once its threads are resolved, the latest commit has been reviewed and its pre-merge checks pass. `review gate` turns that approval into a required check. `scripts/review-gate.mjs` holds the logic and passes a PR when:

- CodeRabbit's latest review is an approval of the head commit. Its plain comment reviews don't count either way; a later request for changes or a dismissed approval does.
- CodeRabbit approved an earlier commit and every commit since is a clean merge of the base branch. This is the case after `pr-autoupdate.yml` merges `main` into an approved PR: CodeRabbit skips that merge commit, so its approval stays on the older one. The gate checks it with git. Following first parents from the head back to the approved commit, each commit must be a merge whose second parent is already on the base branch, and its tree must equal what `git merge-tree` produces for the same two parents. A merge that resolved a conflict or carries any other edit fails that test, and the PR needs a fresh review.
- The PR is a draft. A draft can't merge, and the gate runs again when it is marked ready. This keeps the factory's draft step working: CodeRabbit reviews drafts now, so its findings are usually in by the time the PR is ready.
- The PR is the changesets release PR: branch `changeset-release/main` in this repo, opened by the `seekstone-release-bot` app.
- A maintainer added the `review:override` label. The check output says the gate was overridden and who added the label. Use it when CodeRabbit is down or rate limited, or when a finding is wrong and you'd rather not argue it in the thread.

The gate runs when a PR is opened, pushed to, reopened, marked ready or labelled, and when a review is submitted or dismissed. Reviews from CodeRabbit, a GitHub App, start it. It only reads, so it works on fork PRs, whose token is read-only. It runs the script from the base commit, so a PR that edits the script is still judged by the version on `main`. A PR can still change `review-gate.yml` itself, because GitHub runs a PR's own copy of its workflows. That is true of every required check here, so only maintainers merge, and CodeRabbit's rules for `.github/workflows/` flag such edits.

When the gate fails on a PR you expect to pass:

- **Findings are open.** Fix them or answer in the thread, and resolve each thread. CodeRabbit approves when nothing blocking is left.
- **No review of the latest commit.** Comment `@coderabbitai review`. CodeRabbit sometimes skips a commit, and it doesn't review while it's rate limited. On a factory PR the follow-up asks again on its own after a rate limit (see [Rate-limited reviews](#rate-limited-reviews)); other skips still need the comment.
- **Overriding.** Add `review:override`. Remove it again if you change your mind; the gate reruns either way. CodeRabbit's `@coderabbitai approve` command doesn't work for a PR's own author (`allow_author_approval: false`).

`pr-autoupdate.yml` also reruns when the review gate finishes, so a PR it skipped for a failing gate goes back in line once CodeRabbit approves.

A push runs the gate before CodeRabbit has reviewed the new commit, so that run fails. When CodeRabbit approves the commit and the gate passes, the `re-run stale review gate` job re-runs the failed gate runs on the same commit, so they don't leave the PR looking red. It needs `actions: write` and is skipped for PRs from forks; there, re-run the failed job by hand.

### Review rounds

A PR gets two CodeRabbit rounds. Fix every valid finding, with a test, in each. After the second round, put what's left on Linear tickets, reply in each finding's thread with its ticket link and resolve the thread, and a maintainer dismisses CodeRabbit's change request with a note that links them. Open threads block the merge even after a dismissal or an override, so none can be left unresolved. Dismissing clears the request but isn't an approval, so the gate still fails. Then comment `@coderabbitai review` so CodeRabbit reviews the latest commit and approves it; if it says it already reviewed that commit, use `@coderabbitai full review`. If it still won't approve, the maintainer adds `review:override`. A review requested only to get that approval doesn't count as a third round: anything new it raises goes on a ticket, unless it's a real Major or Critical bug. A Major or Critical finding that is a real bug is fixed or blocks the merge; it is never only ticketed. For a docs PR, search the repo for every copy of a claim before you push a correction, so the same claim isn't flagged again in another file.

### Independent review of safety-critical PRs

CodeRabbit reviews each push against the diff and the threads it has already opened. On SHA-575 (#494) that took five rounds and still missed a way out of the vault: `delete_note` followed a `.trash` symlink. A reviewer who hadn't seen the rounds read the whole diff, ran it, and found it in one pass.

So a PR that touches any of these gets one independent review before merge:

- a write tool, `dispatch.ts`, or the index helpers in `index/doc.ts` and `index/backlinks.ts`;
- `journal.ts`, `atomic-write.ts`, `audit.ts`, `policy.ts`, `vault-path.ts`, `symlinks.ts` or `watcher.ts`;
- any guarantee in `SECURITY.md` or `docs/WRITE-SAFETY.md`.

The reviewer didn't write the PR and hasn't read its review threads. They get the PR, the ticket and the repo's rules, and they:

- read the full diff against `main`, not only the latest commit;
- check every place a path supplied by a user or an agent becomes a filesystem path, and every write against the ordering in `packages/server/CLAUDE.md`;
- verify each finding by running it: a reproduction against the branch, or a mutation that removes the protection and shows which tests still pass;
- post one PR comment with findings marked Blocker, Should fix or Nit, a concrete failure for each, and a verdict: merge, merge after fixes, or don't merge.

Blockers are fixed before merge, and the same reviewer re-checks the fixes. Should-fix items are fixed or ticketed with the maintainer's agreement. Any change pushed after the review that touches the files or guarantees above, Should-fix corrections included, also gets the reviewer's re-check before merge. Don't turn on auto-merge until the independent review, and any re-check, is done: auto-merge is the approval, and the review gate doesn't know about this review. The factory can't run this review itself, so for factory PRs in scope the maintainer arranges it before merging.

### Merging several PRs: auto-merge and the update queue

Because a branch must be up to date with `main`, each merge puts every other open PR behind. To merge a PR after reviewing it, turn on auto-merge (`gh pr merge <n> --auto --squash`, or "Enable auto-merge" on the PR). That is the approval. `pr-autoupdate.yml` does the rest, one PR at a time:

1. On each push to `main`, when auto-merge is turned on, and when a label is removed, `scripts/factory/autoupdate.mjs` looks at the open PRs into `main` that have auto-merge on, aren't drafts and aren't labelled `needs-rebase`.
2. If one of them is already up to date (its CI is running, or it's green and about to merge), it waits. Otherwise it updates the oldest PR that is behind. The update is pushed with the factory app's token, because a commit pushed with the default token doesn't start CI.
3. CI runs, auto-merge merges the PR, and that push to `main` starts the next round.

A PR whose required checks failed is skipped, so it can't hold up the others, and goes back in line once a fix passes. Fixing it is manual: the [CI-fix loop](#the-ci-fix-loop) only acts on draft PRs, and a PR you've approved isn't a draft. PRs from forks are skipped too, because the factory app can't push to a fork; update those by hand. If an update hits a merge conflict, the PR gets the `needs-rebase` label and a comment, and the queue moves on. Resolve the conflict on the branch, then remove the label to put the PR back in line. If the queue stalls (a failure the workflow didn't see, such as the CodSpeed check), run `pr-autoupdate.yml` by hand.

The queue only acts on PRs where a maintainer turned on auto-merge.

### Extra gates on the Linux test leg

`test (ubuntu-latest)` also runs, in order:

- `npm run conformance`: the MCP SDK reference client drives the built server (handshake, exact tool surface, a search and append round-trip).
- `node scripts/check-safety-baseline.mjs`: reruns the harness write-safety suite against the committed golden report.
- `node scripts/sync-server-json.mjs --check`: `server.json` version matches the package.
- `node scripts/check-registries-tools.mjs`: the tool list in `docs/REGISTRIES.md` matches the server.
- `node scripts/build-benchmarks-json.mjs --check`: `benchmarks.json` matches the committed harness baselines.
- `npm run harness -- schema-tax --check`: the tool list the built server serves matches the committed schema-tax baseline. A new or changed tool needs a re-measured baseline in the same PR (CONTRIBUTING, "Adding a tool, prompt, or resource").
- `node scripts/check-docs-sync.mjs`: docs agree with the code and every headline figure matches `benchmarks.json`.
- `node scripts/check-action-inputs.mjs`: inputs passed to pinned GitHub Actions exist on the pinned version.
- `node scripts/check-mermaid.mjs`: every mermaid diagram in the tracked Markdown parses. It doesn't check that a diagram is accurate or readable.
- Coverage gates for server, harness and core, with thresholds in each package's `vitest.config.ts`.

### Coverage on Codecov

`codecov/patch` asks for 80% coverage of the lines a PR changes (`codecov.yml`). CI uploads coverage from the Linux leg and server coverage from the macOS leg, and Codecov merges them, so a line that only runs on macOS (a case-insensitive file system, for example) counts as covered. The macOS run is reporting only; the thresholds are enforced on Linux. It shows red when a PR falls short but it is not a required check, because Codecov doesn't report on every Dependabot PR. The `ignore` list in `codecov.yml` mirrors the coverage excludes in each `vitest.config.ts`; change both together.

## Quality rules

`scripts/quality-rules.mjs` holds the logic and `scripts/check-quality-rules.mjs` runs it in the `quality rules` job. The workflow reruns when labels change, so adding an approval label takes effect without a new push.

On every PR:

- **No weakened tests.** The check fails when a PR deletes a test file, has fewer `it`/`test` declarations in a file than before, or adds `.skip`, `.only`, `.todo`, `.skipIf` or an `x`-prefixed test. Moving a test inside a file is fine. When the weakening is intended, for example a test for a removed feature, a maintainer adds the `tests-weakened:approved` label.
- **No committed `node_modules`.** The check fails when a PR adds or changes a path under a `node_modules` folder, or a `node_modules` symlink (SHA-788). Removing one passes. `.gitignore` lists `node_modules` without a trailing slash so a symlinked one is ignored too.
- **Flaky check.** Each test file the PR adds or changes runs 10 times on Linux, macOS and Windows. Run the same loop locally with `node scripts/run-test-files.mjs --times 10 '["path/to/x.test.ts"]'`.

On PRs labelled `factory`:

- **Scope lock.** The PR may not touch `.github/`, any `CLAUDE.md` or `AGENTS.md`, `.claude/`, `biome.json`, `codecov.yml` or `.coderabbit.yaml`. A `package-lock.json` change needs the `dependencies` label.
- **Size limit.** At most 400 changed lines. Lockfiles, `CHANGELOG.md`, `benchmarks.json`, `packages/harness/fixtures/baseline-reports/` and `.changeset/` don't count.
- **Failing test first** (with the `bug` label). CI puts the PR's source files back to the base commit, keeps the new tests and their helpers (stubs, mocks, fixtures), and requires the tests to fail. A bug fix whose test passes without the fix fails the check.

## Speed

Two checks cover speed: one on every PR and one weekly on real hardware.

- **CodSpeed, on every PR.** `codspeed.yml` runs the hot-path benchmarks in `packages/server/src/bench/` (index build, search, read, links, a journaled write) under CPU simulation, which counts instructions instead of timing them, and compares the result with `main`. A regression fails the required check. Run the same benchmarks locally with `npm run bench -w seekstone`; local numbers are plain timings. A new hot path should get a bench case in the same PR.
- **Weekly wall-clock bench, by hand.** CPU simulation leaves out disk I/O and system calls. `node scripts/weekly-bench.mjs` covers them: it keeps its own clone in `~/.local/share/seekstone-weekly-bench` (change with `--state-dir`), checks out `origin/main`, runs the harness benchmark on the committed 10k-note vault, and compares with the previous run. A regression is rerun once, and only regressions the rerun confirms count. Confirmed regressions become a Linear issue in Triage.
  - `SEEKSTONE_BENCH_LINEAR_TEAM`: the Linear team key to file in. Without it nothing is filed.
  - `SEEKSTONE_BENCH_KEYCHAIN`: the macOS Keychain service that holds the Linear API key (default `seekstone-weekly-bench`).
  - `SEEKSTONE_BENCH_PCT` and `SEEKSTONE_BENCH_MIN_MS`: regression thresholds (default 10% and 0.2 ms).
  - `--dry-run` prints what it would file.

  There is no workflow or schedule for it; where it should run is still open (SHA-519).

## Review and supply chain

- **CodeRabbit** reviews every PR against `main`, drafts included, with the `assertive` profile. Its rules are in `.coderabbit.yaml`, and it also reads `CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`, `docs/WRITE-SAFETY.md` and this page. Its approval is required through the [review gate](#the-review-gate), and its pre-merge checks (conventional-commit title, a linked Linear ticket, write safety and the tool admission bar) must pass before it approves. A maintainer can waive a failing pre-merge check or override the gate. It never pushes commits.
- **Harden-Runner** is the first step of every job in every workflow, in audit mode: it records outbound network calls but doesn't block them yet (SHA-517).
- **Pinned actions.** Every action is pinned to a commit SHA, and `check-action-inputs.mjs` checks the inputs against the pinned version.
- **Scorecard** (`scorecard.yml`) runs weekly, on pushes to `main` and on branch protection changes.
- **Releases** run in the protected `release` environment with OIDC trusted publishing to npm, so no npm token exists. See [`RELEASING.md`](RELEASING.md).

## The factory

The factory turns one Linear ticket into a PR with no person at the keyboard. The agent follows the playbook in [`.claude/skills/factory/SKILL.md`](../.claude/skills/factory/SKILL.md), and its PR goes through every check above plus the `factory` rules.

### Starting a run

```bash
gh workflow run factory.yml -f ticket=SHA-123
```

Before any model time is spent, `scripts/factory/factory.mjs prepare` checks that:

- the `FACTORY_ENABLED` repo variable is `"true"` (this is the off switch),
- fewer than 5 PRs labelled `factory` are open,
- the ticket has the `factory` label in Linear and is in **Todo**,
- no unfinished ticket blocks it,
- the ticket passes the readiness check below.

A ticket that fails the readiness check moves to **Blocked** with the problems as a comment. Otherwise it moves to **In Progress**. Runs queue and go one at a time.

### Ticket readiness

Write tickets from the Linear "Factory Ticket" template. `node scripts/factory-ticket.mjs <ticket.md>` passes a ticket when it has a `## Problem` section, a `## Acceptance criteria` section with at least one checklist item, and none of the template's placeholder text left in. The agent then checks that every criterion can be proven by a test or a command, and blocks with a question when one can't.

### Model and labels

The model comes from the ticket's Linear labels: `factory:opus` always gets Opus; `docs` or `chore` without `bug`, `feature` or `improvement` gets Sonnet; everything else gets Opus. The branch is `factory/<ID>-<slug>` from the ticket title. The PR is labelled `factory`, plus `bug` when the ticket has it, which turns on failing test first.

### Draft PRs

`factory.yml` opens every PR as a draft. `factory-followup.yml` runs `scripts/factory/followup.mjs` each time CI, CodeQL, CodSpeed or Quality rules finishes on a `factory/` branch, and when CodeRabbit's check finishes. The PR stays a draft until every required check has passed on the head commit and CodeRabbit has reviewed that commit. Skipped and neutral results count as passing. A CodeRabbit review counts when it is on the head commit (an approval, a request for changes or a plain comment review), or when its check on the head finished `success`, or `skipped` with "No files to review". Ready for review is also what moves the ticket to In Review. The review gate passes on a draft, so it doesn't hold the draft step up.

### Rate-limited reviews

CodeRabbit's open-source plan reviews about one commit an hour. A commit pushed inside that hour gets a CodeRabbit check that ends `neutral` with "Review rate limited", and CodeRabbit doesn't come back to it (SHA-698). For a factory PR, the follow-up decides `rerequest` when CodeRabbit's newest check on the head is rate limited and finished at least 60 minutes ago. The workflow then comments `@coderabbitai review` with `FACTORY_PR_TOKEN`, under a marker that names the head commit and the check run:

```
@coderabbitai review

<!-- factory-rerequest sha=<head sha> run=<check run id> -->
```

- **Limits.** One request per rate-limited check run, and at most 3 per head commit. Past that the PR waits for a maintainer, and the reason says the cap was reached. Only markers posted by the PR's author count, so a forged marker can only hold a request back.
- **Order.** `factory-blocked` and a running review round still mean nothing happens, and a failing required check on a draft still starts a fix run first. Factory PRs that are already ready for review get the request too.
- **The hourly sweep.** No CI event follows a rate-limited check, so `followup.mjs --sweep` checks every open same-repo `factory/` PR and outputs only the one whose rate-limited check is oldest, or `action=none`. It never outputs a fix, a review round, ready or block. `factory-followup.yml` runs it hourly at :17 (SHA-708). The sweep doesn't post the comment itself: it starts a `workflow_dispatch` run on that PR's branch, which decides again in the branch's concurrency group, so it can't race an event-driven run on the same PR and ask twice. Only that account's markers count toward the cap, so the sweep picks only PRs that `FACTORY_PR_TOKEN`'s account opened, and the comment step checks again before posting (an event-driven run can decide `rerequest` too); otherwise it logs a warning and skips.

### The local CodeRabbit review

A new run that ends in `pr.md` gets a CodeRabbit review before the PR opens (SHA-659). The `local-review` job runs the pinned CodeRabbit CLI (`coderabbit review --agent --deep --base main`, the same policy as the PR review) on the agent's branch and adds a `## Local CodeRabbit review` section to `pr.md`. When it finds anything at Minor or above, the `review-fix` job gives the agent one more pass with the findings in `local-review.md`: it fixes the ones that hold up, explains the rest in that section, and must fix or block on Major and Critical findings. The PR then opens with the fixes in it, and the PR review and the review round follow as usual.

- **The key stays away from the agent.** `CODERABBIT_API_KEY` is used only in `local-review`, which runs on its own runner. The agent can run arbitrary code in its job (tests, npm scripts), and a process it leaves running would outlast its step, so a key in any later step of that job would be within its reach. `local-review` runs scripts from the base commit, never from the branch, and discards the CLI output if it contains the key.
- **Budget.** One local review per run. CodeRabbit includes 10 reviews per rolling hour for this repo, and the factory never passes `--use-credits`. That keeps it free only while the organization's "After included review limits" setting in CodeRabbit is Off or On demand; under Automatic, reviews past the allowance go on and are billed. When the allowance is used up, or the CLI fails or times out (15 minutes), the section says the review was skipped and why, and the PR opens without it.
- **Pinned CLI.** `factory.yml` pins the CLI version and the SHA-256 of its download. To update it, take both from the release's `SHA256SUMS`.
- **When the fix pass doesn't finish** (a timeout, a crash, the Max allowance), the first pass is delivered, and the section lists the findings as not addressed.

### The review round

When CI is green and CodeRabbit has open findings, the follow-up starts one review round before it marks the PR ready. Open findings are any of: CodeRabbit's latest approval or request for changes asks for changes, an unresolved CodeRabbit thread, a finding in its summary comment, or a comment outside the diff from any of its reviews of the head commit. CodeRabbit often posts its findings in one review and approves in another seconds later, so every review on the head counts; reviews of older commits don't, since a later push may have fixed them. The round is a fix run (`factory.yml` with `round=review`) whose input is `review-findings.md`: each finding with its severity and place, quoted as data. The agent fixes the findings that hold up, each with a failing test first, and for the rest writes a reason. Deliver posts reasons for threads as replies from the factory app, only on threads that are still open. Major and Critical findings must be fixed or blocked on.

After the round the PR is marked ready. If anything is still open, it also gets the `factory-review-open` label and a comment, and is left for a maintainer: there is no second round. The round runs once per PR, marked by a comment from the factory app. Until its run posts a done marker, nothing else starts on the commit the round started from. If the round's run fails and the PR is labelled `factory-blocked`, push a fix and remove the label: the new commit goes through the CI-fix loop and the ready step as usual. A CI failure after the round goes through the CI-fix loop as usual. A failing check always goes to the CI-fix loop first, because CI results arrive minutes before CodeRabbit's review and the round should start from a green branch.

### The CI-fix loop

A required check that fails on a draft factory PR starts a fix run. The follow-up workflow posts a marker comment as the factory app (so nobody else can forge one) and starts `factory.yml` in fix mode with the PR, the attempt number and the model. The agent gets the failing logs, fixes the same branch and updates the PR description. Only one fix runs per head commit.

- **Attempts.** Two fix attempts per PR. A ticket that started on Sonnet gets a third, and that last one runs on Opus.
- **Out of attempts.** If required checks still fail, the follow-up workflow comments on the PR, adds the `factory-blocked` label and moves the ticket to Blocked. It does the same if it cannot start the fix run.
- **By hand.** `gh workflow run factory-followup.yml -f branch=factory/SHA-123-slug` makes the same decision a CI event would. `factory.yml` also takes `pr`, `attempt`, `model` and `round` inputs, but those are meant for the follow-up workflow.

### The `factory-blocked` label

The factory applies `factory-blocked` to a PR when it gives up on it: attempts ran out, the fix run could not start or failed before delivering, or the Max allowance ran out during a fix run. Nobody needs to add it by hand. While the label is on, the follow-up workflow does nothing for the PR: no more fix attempts and no marking ready. It also moves the ticket back to Blocked if PR activity moved it elsewhere. Nothing removes the label for you, so remove it by hand once the PR is fixed or you want the factory to try again.

### Nightly run

`factory-nightly.yml` runs at 07:00 UTC every day (2 AM US Eastern, 3 AM during daylight saving) and can be started by hand. If `FACTORY_ENABLED` is not `"true"` it picks nothing. Otherwise it takes tickets that are in Todo, labelled `factory` and have no open blocker, ordered by Linear priority (Urgent first, no priority last) and then by age, oldest first. It takes at most `FACTORY_NIGHTLY_LIMIT` tickets (default 5), and never more than the cap of 5 open `factory` PRs leaves room for.

Tickets run one after another, each as its own `factory.yml` run, and the job waits for each to finish before starting the next. When a run reports that the Max allowance ran out, the night stops. That ticket goes back to Todo with a comment, so a later night picks it up. A fix run that hits the limit blocks its PR instead.

### Factory log and metrics

`factory-report.yml` posts the Factory log comment on SHA-527 every day at 12:00 UTC: what the factory did in the last 24 hours and what is waiting on a person. On Mondays, or when started by hand with `weekly=true`, it adds five weekly metrics: PRs merged, block rate, human review rounds per merged PR, PRs rejected or reverted, and fix attempts started by a CodSpeed failure. It reads GitHub and Linear only and makes no model calls.

### What each job can reach

| Job | Holds | Does |
| --- | --- | --- |
| `prepare` | Linear key | Runs the gate, writes `ticket.md`, moves the ticket. |
| `work` | Claude Code token only | Runs the playbook as its own user, in a sandbox (see below). No Linear key, no write token, no network, no `git push`. Its only output is an artifact with `pr.md` or `blocked.md` and a git bundle. The transcript is kept as an artifact for 14 days. |
| `local-review` | CodeRabbit key | Runs the CodeRabbit CLI on the agent's branch and adds the result to `pr.md`. Runs no agent and no code from the branch. |
| `review-fix` | Claude Code token only | The agent's pass over the local review's findings, with the same limits as `work`. |
| `deliver` | Linear key, factory app token, maintainer PR token | Pushes the branch as the factory GitHub App and opens a draft PR with the maintainer's token (on a fix run, pushes to the PR branch), or comments the agent's questions on the ticket and moves it to Blocked. |

### Keeping the token from the agent

Treat the agent as hostile: a ticket, a file in the repo or a quoted review finding can try to talk it into anything. `work` and `review-fix` hold the Claude Code token. GitHub keeps a job's secrets in the runner's memory for the whole job, and the runner user owns nearly everything on the machine and can use `sudo`. So nothing the agent controls may run as the runner user at any point in those jobs. Before SHA-660, any command the agent ran could read the token from `/proc/<pid>/environ` of the `claude` process.

`scripts/factory/sandbox.sh` sets this up. The agent runs as its own Linux user, `factory-agent`, in a copy of the checkout under `/srv/factory`. That user can't use `sudo`, has no subordinate user IDs, can't read the runner's home (which holds the workspace, `RUNNER_TEMP` and the action code), and can't write anything a later step runs: setup clears world-write across the machine, because the runner image leaves some of it writable. Cron, `at` and Docker are stopped. A fix run, and `review-fix`, check out the factory's own branch. A third user, `factory-install`, installs its dependencies with `npm ci --ignore-scripts` in a scratch folder that holds only the package manifests and the lockfile. All its processes are stopped, and root moves `node_modules` into the agent's copy.

The checkout's git directory is moved out of the copy to `/srv/factory/git`. Root owns that folder (sticky) and its `config`, `hooks`, `info` and `commondir`. The agent can commit, but it can't change the config that git outside its sandbox reads. (Inside its own sandboxed commands it can still pass git any option it likes; that only affects those commands.) This matters because Claude Code runs some git commands outside its sandbox, next to the token. It strips the git environment from those commands, and runs some of them in whatever folder the session is in.

So every `git` the agent's user runs by name is a root-owned wrapper, first on its `PATH`. Outside Claude Code's sandbox, where Claude Code runs its own git, the wrapper pins git to that directory and to a root-owned global config, and turns off fsmonitor and hooks on the command line, which also reaches git inside a submodule. Inside the sandbox (a PID namespace of its own) it runs plain git, so tests can make repositories of their own; anything git runs there stays sandboxed. A process that can't show it's inside is treated as outside. This holds because nothing the agent starts runs outside the sandbox while the token is live; only Claude Code itself does. The repo config ignores submodules. Outside the sandbox, a repository the agent plants anywhere is never used. As a second layer, the checkout's `.git` is root's file pointing at the git directory, in a checkout folder root owns (sticky), and the agent's `~/.gitconfig` is root's. So plain git, run from the checkout with no git environment, also lands on the real repository.

`sandbox.sh run-agent` starts `claude` as `factory-agent`. It builds the agent's environment from scratch and hands the token over on stdin, so the token is never on a command line. Every command the agent runs goes through Claude Code's sandbox: bubblewrap with its own PID namespace and `/proc`, no network, and writes only to the checkout, the git directory and `$FACTORY_DIR`. The sandbox has to start or the run fails, and no command may run outside it. On GitHub Actions, Claude Code also leaves the token out of those commands' environment. Its own file tools can't read or write outside the checkout and `$FACTORY_DIR`. No settings, hooks or MCP servers come from the checkout. With hooks off, the agent runs `npm run format` itself.

After the agent, every process of its user is stopped, by real and effective user ID. Git on its checkout runs as that user too. The runner then takes the outputs back:

- Only the files the factory reads come back (`pr.md`, `blocked.md`, `review-replies.json` and the inputs it was given), copied by root. A link or special file in their place fails the copy, and anything else the agent left is dropped.
- Commits come back through a git mirror the runner made before the agent started. The mirror checks every object and writes a new bundle with only the new commits. A branch that doesn't build on the base commit (a merge of `main` that didn't finish, say) opens no PR; the run blocks and its work is saved.
- Every factory script after the agent runs from a root-owned copy taken from the workflow's own commit.

Before anything uploads, `scripts/factory/secret-scan.mjs` checks the transcript, the outputs and every new commit for the token. It works from the token's SHA-256 and length, recorded before the agent starts, so the scan step never holds the token. On a hit the step deletes the outputs and fails, and nothing reaches the PR, the branch or the ticket. The scan only finds the token as written, not encoded, so it is a second line behind the isolation.

`factory-sandbox.yml` tests all of this on PRs that change it. It runs `sandbox.sh` on the same runner image with a fake token and plays a hostile agent. The checks:

- no readable process environment or command line holds the token;
- `sudo`, `pkexec`, system services and the Docker socket are refused;
- the agent's user can write nothing outside its own folders;
- the git config, hooks, `commondir`, `.git` file, home git config and git wrapper can't be changed or swapped;
- git run the way Claude Code runs it (no git environment, from a folder holding a planted repository) never runs anything planted, and still commits;
- a commit with the token fails the scan, and a smuggled object is dropped from the bundle;
- a link or FIFO in the outputs is refused.

What it can't test without a model, the agent's commands inside Claude Code's sandbox, is checked by a probe run of the factory.

### Saved work

A run never throws its work away. When a run opens or updates no PR (the agent blocked, the allowance ran out, the agent timed out or the run failed), deliver pushes its commits to `factory-saved/<ticket>-<run id>`, including anything the agent left uncommitted. The comment on the Linear ticket links the branch. If the agent leaves both `pr.md` and `blocked.md`, `blocked.md` wins.

The local review's fix pass replaces the first pass only when it rewrites `pr.md` or writes `blocked.md`. When the PR opens with the first pass instead (the fix pass failed, ran out of allowance or left `pr.md` as it was), whatever the fix pass committed or left uncommitted goes to `factory-saved/<ticket>-<run id>-fix-pass`, and the PR description links it. That push is best effort, so it can't hold up the PR. If it fails, the run logs a warning and the work is in the run's `factory-fix-pass` artifact for 7 days.

The next new run of that ticket starts from its newest saved branch, with `main` merged in, and the agent reviews that work against the ticket as it reads then. Fix runs and unfinished fix passes don't resume; their saved branches are for a maintainer to pick up. The nightly run deletes saved branches once their ticket is Done. Branches of open or canceled tickets stay until someone deletes them.

### Setup

- A `factory` environment, limited to `main`, with secrets `CLAUDE_CODE_OAUTH_TOKEN`, `LINEAR_API_KEY`, `FACTORY_APP_PRIVATE_KEY`, `CODERABBIT_API_KEY` (a CodeRabbit API key; without it the local review is skipped) and `FACTORY_PR_TOKEN`.
- Repo variables `FACTORY_APP_CLIENT_ID` and `FACTORY_APP_SLUG` for the factory GitHub App, which has contents and pull-request read/write on this repo only. The App pushes branches, posts the follow-up markers and marks PRs ready, because pushes made with the default token don't trigger CI.
- `FACTORY_PR_TOKEN`: a fine-grained token from the maintainer's account, for this repo only, with Pull requests read and write. The deliver job uses it to open the PR, so the PR's author is the maintainer. CodeRabbit's open-source plan skips PRs authored by a bot without a paid review seat (SHA-697). The follow-up workflow also uses it to post the `@coderabbitai review` comment after a rate limit (see [Rate-limited reviews](#rate-limited-reviews)), which is why only markers from the PR's author count. The token expires after at most a year. When it does, deliver fails with "FACTORY_PR_TOKEN is not set" or a 401 and the branch is pushed with no PR: regenerate the token, update the secret, and re-run the failed job.
- The repo variable `FACTORY_ENABLED`.
- In Linear: the `factory` label, the Todo, In Progress and Blocked statuses, and the "Factory Ticket" template (SHA-514).
