import { describe, expect, it } from 'vitest';
import {
  createdPullRequest,
  deriveReviewStatus,
  reviewStatusLabel,
  hasReviewIntent,
  reviewIntentPr,
  isReviewUnfinished,
  needsRepository,
  prNumberInTitle,
  resolveReviewTarget,
  reviewCommandsIn,
  reviewPostFailure,
  reviewStatusDetail,
  sameReviewRecord,
  splitShellCommands,
  type ReviewRecord,
} from './reviewStatus';

const TARGET = {
  owner: 'acme',
  repo: 'app',
  number: 42,
  url: 'https://github.com/acme/app/pull/42',
  startedAt: '2026-12-01T10:00:00.000Z',
  source: 'posted' as const,
};

describe('splitShellCommands', () => {
  it('keeps a quoted body with separators in one word', () => {
    expect(splitShellCommands(`cd /x && gh pr review 42 --approve -b "LGTM; nice\nwork"`)).toEqual([
      ['cd', '/x'],
      ['gh', 'pr', 'review', '42', '--approve', '-b', 'LGTM; nice\nwork'],
    ]);
  });
});

describe('reviewCommandsIn', () => {
  it('finds a posted review by number, URL and with a repo flag', () => {
    expect(reviewCommandsIn('gh pr review 42 --approve')).toEqual([{ kind: 'post', target: '42' }]);
    expect(reviewCommandsIn('gh pr review --approve https://github.com/acme/app/pull/7')).toEqual([
      { kind: 'post', target: 'https://github.com/acme/app/pull/7' },
    ]);
    expect(reviewCommandsIn('gh pr review 9 -R acme/app -r -b "fix it"')).toEqual([
      { kind: 'post', target: '9', repo: { owner: 'acme', repo: 'app' } },
    ]);
    expect(reviewCommandsIn('gh pr review --repo=acme/app 9 -c --body x')).toEqual([
      { kind: 'post', target: '9', repo: { owner: 'acme', repo: 'app' } },
    ]);
  });

  it('does not take a flag value for the PR', () => {
    expect(reviewCommandsIn('gh pr review --body 12 --approve')).toEqual([]);
  });

  it('finds reads from diff, view and checkout', () => {
    expect(reviewCommandsIn('gh pr diff 42 | head && gh pr view 42 --json title')).toEqual([
      { kind: 'read', target: '42' },
      { kind: 'read', target: '42' },
    ]);
    expect(reviewCommandsIn('/opt/homebrew/bin/gh pr checkout 5')).toEqual([{ kind: 'read', target: '5' }]);
  });

  it('treats a review POST through the API as a post, and a GET as a read', () => {
    const repo = { owner: 'acme', repo: 'app' };
    expect(reviewCommandsIn('gh api repos/acme/app/pulls/42/reviews -f event=APPROVE')).toEqual([
      { kind: 'post', target: '42', repo },
    ]);
    expect(reviewCommandsIn('gh api --method POST /repos/acme/app/pulls/42/reviews/9/events')).toEqual([
      { kind: 'post', target: '42', repo },
    ]);
    expect(reviewCommandsIn('gh api repos/acme/app/pulls/42/files')).toEqual([{ kind: 'read', target: '42', repo }]);
    expect(reviewCommandsIn('gh api -X POST repos/acme/app/pulls/42/comments -f body=x')).toEqual([]);
  });

  it('ignores other commands', () => {
    expect(reviewCommandsIn('gh pr list && echo gh pr review 3 && git push')).toEqual([]);
  });
});

describe('resolveReviewTarget / needsRepository', () => {
  it('resolves a bare number in the fallback repo only when the command names none', () => {
    const [bare] = reviewCommandsIn('gh pr review 42 --approve');
    expect(needsRepository(bare)).toBe(true);
    expect(resolveReviewTarget(bare, null)).toBeNull();
    expect(resolveReviewTarget(bare, { owner: 'acme', repo: 'app' })?.url).toBe(TARGET.url);
    const [named] = reviewCommandsIn('gh pr review 42 -R other/thing');
    expect(needsRepository(named)).toBe(false);
    expect(resolveReviewTarget(named, { owner: 'acme', repo: 'app' })?.url).toBe(
      'https://github.com/other/thing/pull/42'
    );
  });
});

describe('createdPullRequest / prNumberInTitle', () => {
  it('reads the PR a create announced', () => {
    expect(createdPullRequest('gh pr create --fill', 'https://github.com/acme/app/pull/8\n[exit 0]')?.number).toBe(8);
    expect(createdPullRequest('gh pr view 8', 'https://github.com/acme/app/pull/8')).toBeNull();
  });

  it('finds PR#n in a title', () => {
    expect(prNumberInTitle('review | PR#9337 | thing')).toBe(9337);
    expect(prNumberInTitle('PR #12 review')).toBe(12);
    expect(prNumberInTitle('preview build')).toBeNull();
  });
});

describe('reviewPostFailure', () => {
  it('is null for a clean exit', () => {
    expect(reviewPostFailure('$ gh pr review 1 --approve\n(in /x)\n\n[exit 0]\n[no output]')).toBeNull();
  });

  it('takes the first stderr line, tidied', () => {
    const preview = [
      '$ gh pr review 1 --approve',
      '(in /x)',
      '',
      '[stderr]',
      'failed to create review: GraphQL: Can not approve your own pull request (addPullRequestReview)',
      '',
      '[exit 1]',
    ].join('\n');
    expect(reviewPostFailure(preview)).toBe('failed to create review: GraphQL: Can not approve your own pull request');
    expect(reviewPostFailure('[stderr]\nGraphQL: Something broke (addPullRequestReview)\n\n[exit 1]')).toBe(
      'Something broke'
    );
  });

  it('falls back to the exit code', () => {
    expect(reviewPostFailure('$ gh pr review 1\n(in /x)\n\n[exit 2]\n[no output]')).toBe(
      'The command exited with code 2.'
    );
  });
});

describe('deriveReviewStatus', () => {
  const base: ReviewRecord = { target: TARGET };

  it('is reviewing while active and unposted once stopped', () => {
    expect(deriveReviewStatus(base, true).kind).toBe('reviewing');
    expect(deriveReviewStatus(base, false).kind).toBe('unposted');
    expect(isReviewUnfinished(deriveReviewStatus(base, false))).toBe(true);
  });

  it('shows a posted review and whether the head moved past it', () => {
    const record: ReviewRecord = {
      ...base,
      github: {
        headSha: 'b',
        fetchedAt: 1,
        review: { state: 'approved', submittedAt: '2026-12-01T11:00:00.000Z', commit: 'a', url: 'u' },
      },
    };
    const status = deriveReviewStatus(record, false);
    expect(status).toMatchObject({ kind: 'approved', stale: true, url: 'u' });
    expect(isReviewUnfinished(status)).toBe(false);
    expect(reviewStatusDetail(status)).toContain('new commits');
  });

  it('ignores a review from before the agent started', () => {
    const record: ReviewRecord = {
      ...base,
      github: { fetchedAt: 1, review: { state: 'approved', submittedAt: '2026-11-30T00:00:00.000Z' } },
    };
    expect(deriveReviewStatus(record, false).kind).toBe('unposted');
  });

  it('reports a failed or parked post over reviewing', () => {
    expect(deriveReviewStatus({ ...base, failure: { reason: 'nope', at: 'x' } }, true)).toMatchObject({
      kind: 'failed',
      reason: 'nope',
    });
    expect(deriveReviewStatus({ ...base, parked: true }, true).kind).toBe('failed');
  });

  it('words the unposted card as the issue does', () => {
    expect(reviewStatusDetail(deriveReviewStatus(base, false))).toBe(
      'GitHub has no review from you on #42 since this agent started.'
    );
  });
});

describe('sameReviewRecord', () => {
  it('compares what the renderer draws', () => {
    const a: ReviewRecord = { target: TARGET };
    expect(sameReviewRecord(a, { target: { ...TARGET } })).toBe(true);
    expect(sameReviewRecord(a, { ...a, parked: true })).toBe(false);
    expect(sameReviewRecord(a, null)).toBe(false);
    expect(sameReviewRecord(null, undefined)).toBe(true);
  });
});

describe('review intent', () => {
  const repo = { owner: 'acme', repo: 'app' };

  it.each([
    'Review PR#42',
    'review | PR#42 | auth refactor',
    'Code review of PR #42',
    'reviewing? no: review PR#42 please',
  ])('reads %s as a review of #42', title => {
    expect(hasReviewIntent(title)).toBe(true);
    expect(reviewIntentPr(title, repo)?.number).toBe(42);
  });

  it.each([
    '#88 | PR#4661 | realtime session lifetime',
    'Fix PR #12 CI',
    'Port PR#5',
    'address review on PR#9',
    'Address-review PR#9',
    'addressing review feedback on PR#9',
    'Apply review comments to PR#9',
    'Fix the review feedback on PR #9',
    'Preview build for PR#9',
  ])('does not read %s as a review', title => {
    expect(reviewIntentPr(title, repo)).toBeNull();
  });

  it('takes a PR URL in the text over a bare number', () => {
    expect(reviewIntentPr('Review https://github.com/other/thing/pull/7 (was PR#3)', repo)?.url).toBe(
      'https://github.com/other/thing/pull/7'
    );
  });

  it('has intent with no PR named', () => {
    expect(hasReviewIntent('Review the open PR')).toBe(true);
    expect(reviewIntentPr('Review the open PR', repo)).toBeNull();
  });
});

describe('a review on a finished PR', () => {
  it('is unposted but closed, and no longer unfinished', () => {
    const status = deriveReviewStatus({ target: TARGET, github: { prState: 'MERGED', fetchedAt: 1 } }, false);
    expect(status).toMatchObject({ kind: 'unposted', closed: true });
    expect(isReviewUnfinished(status)).toBe(false);
  });
});

describe('the hover card', () => {
  it('never opens its body with the title it sits under', () => {
    const base: ReviewRecord = { target: TARGET };
    const statuses = [
      deriveReviewStatus(base, true),
      deriveReviewStatus(base, false),
      deriveReviewStatus({ ...base, failure: { reason: 'Can not approve your own pull request', at: 'x' } }, false),
      deriveReviewStatus(
        { ...base, github: { fetchedAt: 1, review: { state: 'approved', submittedAt: '2026-12-02T00:00:00.000Z' } } },
        false
      ),
    ];
    for (const status of statuses) {
      const body = reviewStatusDetail(status).toLowerCase();
      expect(body.startsWith(reviewStatusLabel(status).toLowerCase())).toBe(false);
      expect(body).not.toMatch(/^pr #/);
    }
    expect(reviewStatusDetail(statuses[2])).toBe('Can not approve your own pull request');
  });
});
