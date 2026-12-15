#!/usr/bin/env node
// Factory follow-up (SHA-536, SHA-570). Runs each time a CI workflow or a
// check app finishes on a `factory/` branch and decides what the factory PR
// needs next:
//
//   wait    a required check is still running, or CodeRabbit hasn't
//           reviewed the head commit yet
//   fix     a required check failed: start the factory again in fix mode
//   review  CI is green and CodeRabbit has open findings: start the one
//           review round (a fix run that gets review-findings.md)
//   ready   CI is green and CodeRabbit reviewed the head: mark the draft
//           ready, labelled `factory-review-open` if findings are still
//           open after the review round
//   block   out of fix attempts: comment, label `factory-blocked`, and move
//           the ticket to Blocked
//   rerequest  CodeRabbit skipped the head commit on its hourly rate limit
//           an hour or more ago: comment `@coderabbitai review` (SHA-698)
//   none    nothing to do (not a draft, a run is already going, or blocked)
//
// CI failures come first: they show up minutes before CodeRabbit finishes,
// and the review round should start from a green branch. The review round
// runs at most once per PR, whatever the CI-fix attempts do around it.
//
//   node scripts/factory/followup.mjs <branch>
//   node scripts/factory/followup.mjs --sweep
//
// --sweep checks every open same-repo factory PR and outputs only the one
// `rerequest` whose rate-limited check is oldest, with its branch, or
// action=none. No CI event wakes a PR that CodeRabbit skipped, so the
// workflow runs it hourly. The sweep doesn't post: the workflow starts a
// run on the branch, which decides again in the branch's concurrency group.
//
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_OUTPUT. The workflow carries
// out the action this script writes as outputs.

import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gh, ghAll, requiredChecks, requiredState } from './github.mjs';
import { fetchReview, reviewStatus } from './review.mjs';

export { requiredState };

/** Fix attempts after the first run; Sonnet tickets get one more, on Opus. */
export const MAX_FIXES = 2;
export const BLOCKED_LABEL = 'factory-blocked';
export const REVIEW_OPEN_LABEL = 'factory-review-open';
export const MARKER_RE = /<!-- factory-fix sha=([0-9a-f]{7,40}) attempt=(\d+) -->/;
/** Posted when the review round starts, and by deliver when it ends. */
export const REVIEW_START_RE = /<!-- factory-review sha=([0-9a-f]{7,40}) -->/;
export const REVIEW_DONE = '<!-- factory-review-done -->';

export const MODEL_SONNET = /<!-- factory-model sonnet -->/;

/** Minutes to wait after a rate-limited CodeRabbit check before asking again. */
export const RATE_LIMIT_WAIT_MIN = 60;
/** Re-requests per head commit. After that the PR waits for a maintainer. */
export const MAX_REREQUESTS = 3;
export const REREQUEST_RE = /<!-- factory-rerequest sha=([0-9a-f]{7,40}) run=(\d+) -->/;

/**
 * CodeRabbit's newest check on the head, as `{ id, completedAt }`, if it
 * ended rate limited. A run still going counts as the newest.
 */
export function rateLimitedCheck(checkRuns) {
  const newest = checkRuns
    .filter((r) => r.app?.slug === 'coderabbitai')
    .sort((a, b) => Date.parse(b.completed_at ?? '9999') - Date.parse(a.completed_at ?? '9999'))[0];
  const limited =
    newest?.status === 'completed' &&
    newest.conclusion === 'neutral' &&
    /rate limit/i.test(newest.output?.title ?? '');
  return limited ? { id: newest.id, completedAt: newest.completed_at } : null;
}

/**
 * Whether to ask CodeRabbit again (`due`), and why not. Due when the head's
 * newest CodeRabbit check is rate limited, completed RATE_LIMIT_WAIT_MIN or
 * more ago, has no re-request marker yet, and the head has had fewer than
 * MAX_REREQUESTS. Only markers by `author` (the PR's author, the account
 * behind FACTORY_PR_TOKEN) count; a forged one can only hold a request back.
 */
export function rerequestCheck({ checkRuns, comments, headSha, author, now }) {
  const check = rateLimitedCheck(checkRuns);
  if (!check) return { due: false };
  const runs = comments
    .filter((c) => c.user?.login === author)
    .map((c) => c.body?.match(REREQUEST_RE))
    .filter((m) => m && sameCommit(headSha, m[1]))
    .map((m) => Number(m[2]));
  let reason;
  if (runs.includes(check.id)) reason = 'CodeRabbit was already asked again after this check';
  else if (runs.length >= MAX_REREQUESTS) {
    reason = `CodeRabbit was asked again ${runs.length} times on this commit (MAX_REREQUESTS)`;
  } else if (now - Date.parse(check.completedAt) < RATE_LIMIT_WAIT_MIN * 60_000) {
    reason = 'CodeRabbit is rate limited; asking again an hour after its check';
  }
  return { due: !reason, check, reason };
}

export const rerequestDue = (args) => rerequestCheck(args).due;

/**
 * Fix attempts already started, from the marker comments, and whether one
 * targets `sha`. Only comments by `bot` (the factory app) count; anyone who
 * can comment on the PR could otherwise post a marker.
 */
export function fixHistory(comments, sha, bot) {
  let attempts = 0;
  let forSha = false;
  for (const c of comments) {
    if (c.user?.login !== bot) continue;
    const m = c.body?.match(MARKER_RE);
    if (!m) continue;
    attempts = Math.max(attempts, Number(m[2]));
    if (sha.startsWith(m[1]) || m[1].startsWith(sha)) forSha = true;
  }
  return { attempts, forSha };
}

/**
 * Whether the review round started and ended, from the factory app's
 * markers, and the commit it started on.
 */
export function reviewRound(comments, bot) {
  const mine = comments.filter((c) => c.user?.login === bot);
  const sha = mine.map((c) => c.body?.match(REVIEW_START_RE)?.[1]).find(Boolean) ?? null;
  return { started: sha !== null, sha, done: mine.some((c) => c.body?.includes(REVIEW_DONE)) };
}

const sameCommit = (a, b) => a.startsWith(b) || b.startsWith(a);

export function markerFor(sha, attempt) {
  return `<!-- factory-fix sha=${sha} attempt=${attempt} -->`;
}

/** The ticket ID a factory branch carries, or null. */
export function ticketFromBranch(branch) {
  return branch.match(/^factory\/([A-Z][A-Z0-9]*-\d+)(?:-|$)/)?.[1] ?? null;
}

const rerequest = (again) => ({ action: 'rerequest', checkRun: again.check.id });

/** Once CI is green: wait for CodeRabbit, run the review round once, or mark ready. */
function afterCi(review, round, again) {
  if (!review.reviewed) {
    if (again.due) return rerequest(again);
    return {
      action: 'wait',
      reason: again.reason ?? 'waiting on the CodeRabbit review of this commit',
    };
  }
  if (!review.changesRequested && review.open === 0) return { action: 'ready' };
  const findings = `${review.open} open finding(s)${review.changesRequested ? ', changes requested' : ''}`;
  if (!round.started) return { action: 'review', reason: `CodeRabbit: ${findings}` };
  return {
    action: 'ready',
    label: REVIEW_OPEN_LABEL,
    reason: `CodeRabbit still has ${findings} after the factory's review round.`,
  };
}

/**
 * What to do next. `sonnet` is whether the ticket's first runs used Sonnet,
 * which earns one final Opus attempt. `review` is reviewStatus() for the head.
 * `author` is the PR's author, whose re-request markers count, and `now` is
 * the time in milliseconds.
 */
export function decide({ pr, required, checkRuns, comments, sonnet, bot, review, author, now }) {
  if (pr.labels.includes(BLOCKED_LABEL)) return { action: 'none', reason: 'blocked' };
  // The review run pushes and then posts its done marker; until then its
  // branch is in motion, so nothing else starts. Only on the commit the
  // round started from: a round that died without its done marker (and got
  // factory-blocked) mustn't hold the PR once someone pushes a fix.
  const round = reviewRound(comments, bot);
  if (round.started && !round.done && sameCommit(pr.headSha, round.sha)) {
    return { action: 'none', reason: 'the review round is still running' };
  }
  const again = rerequestCheck({ checkRuns, comments, headSha: pr.headSha, author, now });
  if (!pr.draft) {
    return again.due
      ? rerequest(again)
      : { action: 'none', reason: again.reason ?? 'already ready for review' };
  }
  const { pending, failed } = requiredState(required, checkRuns);
  if (failed.length === 0) {
    return pending.length === 0
      ? afterCi(review, round, again)
      : { action: 'wait', reason: `waiting on ${pending.join(', ')}` };
  }
  const { attempts, forSha } = fixHistory(comments, pr.headSha, bot);
  if (forSha) return { action: 'none', reason: 'a fix for this commit is already running' };
  const max = MAX_FIXES + (sonnet ? 1 : 0);
  if (attempts >= max) {
    return {
      action: 'block',
      failed,
      reason: `Required checks still fail after ${attempts} fix attempt(s): ${failed.join(', ')}.`,
    };
  }
  const attempt = attempts + 1;
  return {
    action: 'fix',
    failed,
    attempt,
    model: sonnet && attempt === max ? 'opus' : undefined,
  };
}

async function main() {
  const branch = process.argv[2] ?? '';
  const repo = process.env.GITHUB_REPOSITORY;
  const ticket = ticketFromBranch(branch);
  const out = (pairs) => {
    const lines = Object.entries(pairs).map(([k, v]) => `${k}=${v}`);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
    }
    for (const l of lines) console.log(l);
  };
  const env = { bot: process.env.FACTORY_BOT_LOGIN, now: Date.now() };
  if (branch === '--sweep') {
    const poster = process.env.REREQUEST_LOGIN;
    const got = await sweep(repo, { ...env, poster, required: await requiredChecks(repo) });
    return out(got ? { ...outputs(got, got.ticket), branch: got.branch } : { action: 'none' });
  }
  if (!ticket) return out({ action: 'none' });

  const owner = repo.split('/')[0];
  const prs = await gh(
    `repos/${repo}/pulls?state=open&head=${owner}:${encodeURIComponent(branch)}`,
  );
  if (prs.length === 0) return out({ action: 'none' });
  const got = await decidePr(repo, prs[0], { ...env, required: await requiredChecks(repo) });
  const { pr, d } = got;
  console.log(`PR #${pr.number} (${pr.headSha.slice(0, 7)}): ${d.action} ${d.reason ?? ''}`);
  out(outputs(got, ticket));
}

/** Fetches what decide() needs for open PR `p` and decides. `deps` stands in for GitHub in tests. */
export async function decidePr(repo, p, { required, bot, now, deps = {} }) {
  const { get = gh, getAll = ghAll, getReview = fetchReview } = deps;
  if (!bot) throw new Error('FACTORY_BOT_LOGIN is not set');
  const pr = {
    number: p.number,
    draft: p.draft,
    headSha: p.head.sha,
    labels: p.labels.map((l) => l.name),
  };
  const checkRuns = (await get(`repos/${repo}/commits/${pr.headSha}/check-runs?per_page=100`))
    .check_runs;
  const comments = await getAll(`repos/${repo}/issues/${pr.number}/comments?per_page=100`);
  // deliver writes the model into the PR body when it opens the PR.
  const sonnet = MODEL_SONNET.test(p.body ?? '');
  const review = reviewStatus({
    ...(await getReview(repo, pr.number)),
    comments,
    checkRuns,
    headSha: pr.headSha,
  });
  // deliver opens the PR with FACTORY_PR_TOKEN, so its author is that account.
  const author = p.user?.login ?? '';
  const d = decide({ pr, required, checkRuns, comments, sonnet, bot, review, author, now });
  return { pr, author, d, limited: rateLimitedCheck(checkRuns) };
}

/**
 * The one open factory PR to ask CodeRabbit about again, oldest
 * rate-limited check first, or null. Only same-repo `factory/` branches
 * count, and only `rerequest` comes out: fixes, review rounds and the
 * rest stay with the event-driven runs. `poster` is the account that posts
 * the re-request (FACTORY_PR_TOKEN's); a PR it didn't open is skipped,
 * since its markers wouldn't count and the posting step would skip it.
 */
export async function sweep(repo, { required, bot, now, poster, deps = {} }) {
  const { getAll = ghAll } = deps;
  if (!poster) throw new Error('REREQUEST_LOGIN is not set');
  const prs = await getAll(`repos/${repo}/pulls?state=open&per_page=100`);
  let best = null;
  for (const p of prs) {
    if (!ticketFromBranch(p.head.ref) || p.head.repo?.full_name !== repo) continue;
    if (p.user?.login !== poster) continue;
    const got = await decidePr(repo, p, { required, bot, now, deps });
    if (got.d.action !== 'rerequest') continue;
    const at = Date.parse(got.limited.completedAt);
    if (!best || at < best.at) {
      best = { ...got, at, branch: p.head.ref, ticket: ticketFromBranch(p.head.ref) };
    }
  }
  return best;
}

/** The step outputs for a decision. */
export function outputs({ pr, author, d }, ticket) {
  return {
    action: d.action,
    pr: pr.number,
    ticket,
    sha: pr.headSha,
    attempt: d.attempt ?? '',
    model: d.model ?? '',
    label: d.label ?? '',
    failed: JSON.stringify(d.failed ?? []),
    reason: JSON.stringify(d.reason ?? ''),
    check_run: d.checkRun ?? '',
    author,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`::error::${e.message}`);
    process.exit(1);
  });
}
