import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  decide,
  decidePr,
  fixHistory,
  MAX_FIXES,
  MAX_REREQUESTS,
  markerFor,
  outputs,
  RATE_LIMIT_WAIT_MIN,
  REVIEW_DONE,
  REVIEW_OPEN_LABEL,
  rateLimitedCheck,
  requiredState,
  rerequestDue,
  reviewRound,
  sweep,
  ticketFromBranch,
} from './followup.mjs';
import { reviewStatus } from './review.mjs';

const REQUIRED = ['test (ubuntu-latest)', 'quality rules'];
const run = (id: number, name: string, status: string, conclusion: string | null = null) => ({
  id,
  name,
  status,
  conclusion,
});
const green = [
  run(1, 'test (ubuntu-latest)', 'completed', 'success'),
  run(2, 'quality rules', 'completed', 'success'),
];
const red = [
  run(1, 'test (ubuntu-latest)', 'completed', 'failure'),
  run(2, 'quality rules', 'completed', 'success'),
];
const SHA = 'abc1234def5678';
const BOT = 'seekstone-factory[bot]';
const mine = (body: string) => ({ user: { login: BOT }, body });
const pr = (over = {}) => ({ number: 7, draft: true, headSha: SHA, labels: [], ...over });

const clean = { reviewed: true, changesRequested: false, open: 0 };
const base = { required: REQUIRED, comments: [], sonnet: false, bot: BOT, review: clean };
const started = mine(`Starting the review round.\n\n<!-- factory-review sha=${SHA} -->`);
const done = mine(`Review round finished.\n\n${REVIEW_DONE}`);

describe('requiredState', () => {
  it('uses the newest run per check and treats skipped as passing', () => {
    const runs = [
      run(1, 'quality rules', 'completed', 'cancelled'),
      run(5, 'quality rules', 'completed', 'skipped'),
      run(2, 'test (ubuntu-latest)', 'in_progress'),
    ];
    expect(requiredState(REQUIRED, runs)).toEqual({
      pending: ['test (ubuntu-latest)'],
      failed: [],
    });
  });

  it('counts a missing check as pending and a cancelled one as failed', () => {
    expect(requiredState(REQUIRED, [run(1, 'quality rules', 'completed', 'cancelled')])).toEqual({
      pending: ['test (ubuntu-latest)'],
      failed: ['quality rules'],
    });
  });
});

describe('fixHistory', () => {
  it('counts attempts and spots a fix already started for this commit', () => {
    const comments = [mine('hi'), mine(`x ${markerFor('0000000', 1)}`)];
    expect(fixHistory(comments, SHA, BOT)).toEqual({ attempts: 1, forSha: false });
    comments.push(mine(markerFor(SHA, 2)));
    expect(fixHistory(comments, SHA, BOT)).toEqual({ attempts: 2, forSha: true });
  });

  it('ignores markers posted by anyone but the factory app', () => {
    const forged = [{ user: { login: 'someone' }, body: markerFor(SHA, MAX_FIXES) }];
    expect(fixHistory(forged, SHA, BOT)).toEqual({ attempts: 0, forSha: false });
    expect(decide({ ...base, comments: forged, pr: pr(), checkRuns: red })).toMatchObject({
      action: 'fix',
      attempt: 1,
    });
  });
});

describe('ticketFromBranch', () => {
  it('reads the ticket from a factory branch only', () => {
    expect(ticketFromBranch('factory/SHA-196-unit-test')).toBe('SHA-196');
    expect(ticketFromBranch('factory/SHA-7')).toBe('SHA-7');
    expect(ticketFromBranch('feature/SHA-196-x')).toBeNull();
    expect(ticketFromBranch('factory/SHA-196x')).toBeNull();
  });
});

describe('decide', () => {
  it('marks a green draft ready', () => {
    expect(decide({ ...base, pr: pr(), checkRuns: green })).toEqual({ action: 'ready' });
  });

  it('waits while required checks run', () => {
    const d = decide({ ...base, pr: pr(), checkRuns: [green[0]] });
    expect(d.action).toBe('wait');
  });

  it('does nothing for a PR that is ready or blocked', () => {
    expect(decide({ ...base, pr: pr({ draft: false }), checkRuns: red }).action).toBe('none');
    expect(
      decide({ ...base, pr: pr({ labels: ['factory-blocked'] }), checkRuns: red }).action,
    ).toBe('none');
  });

  it('starts fix attempt 1 on a red check, without waiting for the rest', () => {
    const d = decide({ ...base, pr: pr(), checkRuns: [red[0]] });
    expect(d).toEqual({
      action: 'fix',
      failed: ['test (ubuntu-latest)'],
      attempt: 1,
      model: undefined,
    });
  });

  it('starts only one fix per commit', () => {
    const comments = [mine(markerFor(SHA, 1))];
    expect(decide({ ...base, comments, pr: pr(), checkRuns: red }).action).toBe('none');
  });

  it('blocks after the last attempt', () => {
    const comments = [mine(markerFor('1111111', MAX_FIXES))];
    const d = decide({ ...base, comments, pr: pr(), checkRuns: red });
    expect(d.action).toBe('block');
    expect(d.reason).toContain('test (ubuntu-latest)');
  });

  it('gives a Sonnet ticket one final attempt on Opus', () => {
    const comments = [mine(markerFor('1111111', MAX_FIXES))];
    const d = decide({ ...base, sonnet: true, comments, pr: pr(), checkRuns: red });
    expect(d).toMatchObject({ action: 'fix', attempt: MAX_FIXES + 1, model: 'opus' });
    const before = decide({ ...base, sonnet: true, pr: pr(), checkRuns: red });
    expect(before.model).toBeUndefined();
  });
});

describe('reviewRound', () => {
  it('reads the start and done markers from the factory app only', () => {
    expect(reviewRound([started], BOT)).toEqual({ started: true, sha: SHA, done: false });
    expect(reviewRound([started, done], BOT)).toEqual({ started: true, sha: SHA, done: true });
    const forged = [{ ...started, user: { login: 'someone' } }];
    expect(reviewRound(forged, BOT)).toEqual({ started: false, sha: null, done: false });
  });
});

describe('decide: the CodeRabbit review round', () => {
  const findings = { reviewed: true, changesRequested: true, open: 3 };

  it('keeps a green draft waiting until CodeRabbit has reviewed the head', () => {
    const review = { ...clean, reviewed: false };
    expect(decide({ ...base, review, pr: pr(), checkRuns: green })).toMatchObject({
      action: 'wait',
      reason: expect.stringContaining('CodeRabbit'),
    });
  });

  it('starts the review round once CI is green and CodeRabbit has findings', () => {
    expect(decide({ ...base, review: findings, pr: pr(), checkRuns: green })).toEqual({
      action: 'review',
      reason: 'CodeRabbit: 3 open finding(s), changes requested',
    });
    const threadsOnly = { ...clean, open: 1 };
    expect(decide({ ...base, review: threadsOnly, pr: pr(), checkRuns: green }).action).toBe(
      'review',
    );
    const blockedOnly = { ...clean, changesRequested: true };
    expect(decide({ ...base, review: blockedOnly, pr: pr(), checkRuns: green }).action).toBe(
      'review',
    );
  });

  it('fixes CI first when CI fails and CodeRabbit has findings too', () => {
    expect(decide({ ...base, review: findings, pr: pr(), checkRuns: red })).toMatchObject({
      action: 'fix',
      attempt: 1,
    });
  });

  it('does nothing while the review round runs, even if CI fails', () => {
    const d = decide({ ...base, review: findings, comments: [started], pr: pr(), checkRuns: red });
    expect(d).toEqual({ action: 'none', reason: 'the review round is still running' });
  });

  it('lets a new commit go on when a round died without its done marker', () => {
    const old = mine('Starting the review round.\n\n<!-- factory-review sha=1111111 -->');
    expect(reviewRound([old], BOT)).toEqual({ started: true, sha: '1111111', done: false });
    const comments = [old];
    expect(decide({ ...base, review: findings, comments, pr: pr(), checkRuns: red })).toMatchObject(
      { action: 'fix', attempt: 1 },
    );
    expect(
      decide({ ...base, review: findings, comments, pr: pr(), checkRuns: green }),
    ).toMatchObject({ action: 'ready', label: REVIEW_OPEN_LABEL });
  });

  it('marks ready with the label when findings are still open after the round', () => {
    const d = decide({
      ...base,
      review: findings,
      comments: [started, done],
      pr: pr(),
      checkRuns: green,
    });
    expect(d).toMatchObject({ action: 'ready', label: REVIEW_OPEN_LABEL });
    expect(d.reason).toContain('3 open finding(s)');
  });

  it('marks ready without the label when the round cleared everything', () => {
    const d = decide({ ...base, comments: [started, done], pr: pr(), checkRuns: green });
    expect(d).toEqual({ action: 'ready' });
  });

  it('still waits for CodeRabbit on the new head after the round', () => {
    const review = { ...findings, reviewed: false };
    const d = decide({ ...base, review, comments: [started, done], pr: pr(), checkRuns: green });
    expect(d.action).toBe('wait');
  });

  it('keeps the CI-fix loop going after the round, without a second round', () => {
    const comments = [started, done, mine(markerFor('1111111', 1))];
    expect(decide({ ...base, review: findings, comments, pr: pr(), checkRuns: red })).toMatchObject(
      { action: 'fix', attempt: 2 },
    );
    expect(decide({ ...base, review: findings, comments, pr: pr(), checkRuns: green }).action).toBe(
      'ready',
    );
  });

  it('starts the round for an outside-diff finding followed by an approval on the head', () => {
    const body = readFileSync(
      new URL('./fixtures/coderabbit-review-outside-diff.md', import.meta.url),
      'utf8',
    );
    const author = { login: 'coderabbitai' };
    const reviews = [
      { author, state: 'COMMENTED', body, commit: { oid: SHA } },
      { author, state: 'APPROVED', body: '', commit: { oid: SHA } },
    ];
    const review = reviewStatus({
      reviews,
      threads: [],
      comments: [],
      checkRuns: [],
      headSha: SHA,
    });
    expect(decide({ ...base, review, pr: pr(), checkRuns: green })).toEqual({
      action: 'review',
      reason: 'CodeRabbit: 1 open finding(s)',
    });
  });
});

describe('decide: rate-limited reviews', () => {
  const AUTHOR = 'maintainer';
  const NOW = Date.parse('2026-12-13T21:00:00Z');
  const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
  const rabbit = (id: number, conclusion: string, title: string, completedAt: string) => ({
    id,
    name: 'CodeRabbit',
    app: { slug: 'coderabbitai' },
    status: 'completed',
    conclusion,
    output: { title },
    completed_at: completedAt,
  });
  const limited = (id: number, ago: number) =>
    rabbit(id, 'neutral', 'Review rate limited', minutesAgo(ago));
  const marker = (sha: string, id: number, login = AUTHOR) => ({
    user: { login },
    body: `@coderabbitai review\n\n<!-- factory-rerequest sha=${sha} run=${id} -->`,
  });
  const rl = { ...base, author: AUTHOR, now: NOW, review: { ...clean, reviewed: false } };
  const rerequest9 = { action: 'rerequest', checkRun: 9 };

  it('finds a rate-limited CodeRabbit check and nothing else', () => {
    const check = limited(9, 61);
    expect(rateLimitedCheck([check])).toEqual({ id: 9, completedAt: check.completed_at });
    expect(rateLimitedCheck([rabbit(9, 'success', 'Review completed', minutesAgo(5))])).toBeNull();
    const noFiles = rabbit(9, 'skipped', 'No files to review', minutesAgo(5));
    expect(rateLimitedCheck([noFiles])).toBeNull();
    expect(rateLimitedCheck([{ ...check, app: { slug: 'some-other-app' } }])).toBeNull();
  });

  it('uses the newest CodeRabbit check by completion time', () => {
    const reviewed = rabbit(3, 'success', 'Review completed', minutesAgo(10));
    expect(rateLimitedCheck([reviewed, limited(9, 61)])).toBeNull();
    expect(rateLimitedCheck([limited(3, 61), reviewed])).toBeNull();
    expect(rateLimitedCheck([reviewed, limited(9, 5)])?.id).toBe(9);
    const running = { ...limited(10, 0), status: 'in_progress', completed_at: null };
    expect(rateLimitedCheck([limited(9, 61), running])).toBeNull();
    expect(rateLimitedCheck([running, limited(9, 61)])).toBeNull();
  });

  it('asks again on a green draft 61 minutes after the limit, and waits at 59', () => {
    expect(RATE_LIMIT_WAIT_MIN).toBe(60);
    const at61 = decide({ ...rl, pr: pr(), checkRuns: [...green, limited(9, 61)] });
    expect(at61).toEqual(rerequest9);
    const at59 = decide({ ...rl, pr: pr(), checkRuns: [...green, limited(9, 59)] });
    expect(at59).toMatchObject({ action: 'wait', reason: expect.stringContaining('rate limited') });
  });

  it('asks once per rate-limited check run', () => {
    const checkRuns = [...green, limited(9, 61)];
    const same = decide({ ...rl, comments: [marker(SHA, 9)], pr: pr(), checkRuns });
    expect(same).toMatchObject({ action: 'wait', reason: expect.stringContaining('already') });
    const older = decide({ ...rl, comments: [marker(SHA, 4)], pr: pr(), checkRuns });
    expect(older).toEqual(rerequest9);
    const otherHead = decide({ ...rl, comments: [marker('1111111', 9)], pr: pr(), checkRuns });
    expect(otherHead.action).toBe('rerequest');
  });

  it('stops at MAX_REREQUESTS per head commit', () => {
    expect(MAX_REREQUESTS).toBe(3);
    const comments = [1, 2, 3].map((id) => marker(SHA.slice(0, 7), id));
    const checkRuns = [...green, limited(9, 61)];
    const cap = expect.stringContaining('MAX_REREQUESTS');
    const draft = decide({ ...rl, comments, pr: pr(), checkRuns });
    expect(draft).toMatchObject({ action: 'wait', reason: cap });
    const ready = decide({ ...rl, comments, pr: pr({ draft: false }), checkRuns });
    expect(ready).toMatchObject({ action: 'none', reason: cap });
    const under = decide({ ...rl, comments: comments.slice(1), pr: pr(), checkRuns });
    expect(under.action).toBe('rerequest');
  });

  it("ignores markers posted by anyone but the PR's author", () => {
    const checkRuns = [...green, limited(9, 61)];
    const forged = [marker(SHA, 9, 'someone'), marker(SHA, 9, BOT)];
    expect(decide({ ...rl, comments: forged, pr: pr(), checkRuns }).action).toBe('rerequest');
    const many = [1, 2, 3].map((id) => marker(SHA, id, 'someone'));
    const args = { checkRuns, comments: many, headSha: SHA, author: AUTHOR, now: NOW };
    expect(rerequestDue(args)).toBe(true);
  });

  it('asks again on a PR that is ready for review, and otherwise leaves it alone', () => {
    const ready = pr({ draft: false });
    expect(decide({ ...rl, pr: ready, checkRuns: [...green, limited(9, 61)] })).toEqual(rerequest9);
    expect(decide({ ...rl, pr: ready, checkRuns: green })).toEqual({
      action: 'none',
      reason: 'already ready for review',
    });
  });

  it('fixes a failing check first, even when CodeRabbit is rate limited', () => {
    const d = decide({ ...rl, pr: pr(), checkRuns: [...red, limited(9, 61)] });
    expect(d).toMatchObject({ action: 'fix', attempt: 1 });
  });

  it('does nothing when blocked or while the review round runs', () => {
    const checkRuns = [...green, limited(9, 61)];
    for (const draft of [true, false]) {
      const blocked = pr({ draft, labels: ['factory-blocked'] });
      expect(decide({ ...rl, pr: blocked, checkRuns }).reason).toBe('blocked');
      const d = decide({ ...rl, comments: [started], pr: pr({ draft }), checkRuns });
      expect(d).toEqual({ action: 'none', reason: 'the review round is still running' });
    }
  });

  it('grows the outputs by only check_run and author', () => {
    const before = ['action', 'pr', 'ticket', 'sha', 'attempt', 'model', 'label', 'failed'];
    const got = outputs({ pr: pr(), author: AUTHOR, d: rerequest9 }, 'SHA-1');
    expect(Object.keys(got)).toEqual([...before, 'reason', 'check_run', 'author']);
    expect(got).toMatchObject({ check_run: 9, author: AUTHOR, attempt: '' });
    const ready = outputs({ pr: pr(), author: AUTHOR, d: { action: 'ready' } }, 'SHA-1');
    expect(ready.check_run).toBe('');
  });

  describe('sweep', () => {
    const REPO = 'owner/seekstone';
    // PRs 1-3 rate limited at different times (3 is ready for review), 4 red,
    // 5 green with findings, 6 green and reviewed, 7 a fork, 8 not factory/.
    const runs = [
      [...green, limited(11, 70)],
      [...green, limited(12, 90)],
      [...green, limited(13, 65)],
      [...red, limited(14, 120)],
      green,
      [...green, rabbit(16, 'success', 'Review completed', minutesAgo(5))],
      [...green, limited(17, 200)],
      [...green, limited(18, 200)],
    ];
    const prs = runs.map((_, i) => ({
      number: i + 1,
      draft: i !== 2,
      labels: [],
      user: { login: AUTHOR },
      head: {
        ref: `${i === 7 ? 'feature' : 'factory'}/SHA-${i + 1}-x`,
        sha: String(i + 1).repeat(7),
        repo: { full_name: i === 6 ? 'someone/seekstone' : REPO },
      },
    }));
    const changes = { author: { login: 'coderabbitai' }, state: 'CHANGES_REQUESTED' };
    const opts = (list: typeof prs, comments: object[] = [], bot = BOT, poster = AUTHOR) => ({
      required: REQUIRED,
      bot,
      now: NOW,
      poster,
      deps: {
        get: async (path: string) => ({
          check_runs: runs[Number(path.split('/commits/')[1][0]) - 1],
        }),
        getAll: async (path: string) => (path.includes('/pulls?') ? list : comments),
        getReview: async (_repo: string, n: number) => ({
          reviews: n === 5 ? [{ ...changes, commit: { oid: '5555555' } }] : [],
          threads: [],
        }),
      },
    });

    it('outputs only the PR whose rate-limited check completed first', async () => {
      const got = await sweep(REPO, opts(prs));
      expect(got).toMatchObject({ pr: { number: 2 }, d: { action: 'rerequest', checkRun: 12 } });
      expect(got?.branch).toBe('factory/SHA-2-x');
      expect(outputs(got, got.ticket)).toMatchObject({ pr: 2, ticket: 'SHA-2', check_run: 12 });
      expect((await sweep(REPO, opts([prs[0], prs[2]])))?.pr.number).toBe(1);
    });

    it('ignores forks and branches that are not factory/', async () => {
      expect(await sweep(REPO, opts([prs[6], prs[7]]))).toBeNull();
      expect((await sweep(REPO, opts([prs[6], prs[7], prs[2]])))?.pr.number).toBe(3);
    });

    it('never outputs fix, review, ready or block', async () => {
      const others = [prs[3], prs[4], prs[5]];
      const each = await Promise.all(others.map((p) => decidePr(REPO, p, opts(others))));
      expect(each.map((g) => g.d.action)).toEqual(['fix', 'review', 'ready']);
      expect(await sweep(REPO, opts(others))).toBeNull();
      const outOfFixes = opts([prs[3]], [mine(markerFor('1111111', MAX_FIXES))]);
      expect((await decidePr(REPO, prs[3], outOfFixes)).d.action).toBe('block');
      expect(await sweep(REPO, outOfFixes)).toBeNull();
    });

    it("skips a PR the re-request account didn't open, and picks the next one", async () => {
      const other = { ...prs[1], user: { login: 'someone-else' } };
      const got = await sweep(REPO, opts([prs[0], other, prs[2]]));
      expect(got?.pr.number).toBe(1);
      expect(await sweep(REPO, opts([other]))).toBeNull();
    });

    it('needs the re-request account', async () => {
      await expect(sweep(REPO, opts(prs, [], BOT, ''))).rejects.toThrow('REREQUEST_LOGIN');
    });

    it('needs the factory app login', async () => {
      await expect(decidePr(REPO, prs[0], opts(prs, [], ''))).rejects.toThrow('FACTORY_BOT_LOGIN');
    });
  });
});
