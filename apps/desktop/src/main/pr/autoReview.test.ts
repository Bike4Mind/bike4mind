import { describe, expect, it } from 'vitest';
import type { PrBinding, PrSnapshot, PrViewerReview } from '@shared/pullRequest';
import {
  AUTO_REVIEW_SETTLE_MS,
  autoReviewPrompt,
  autoReviewToolRefusal,
  autoReviewTrigger,
  planAutoReview,
} from './autoReview';
import { REF, snapshot } from './prTestSupport';

function review(overrides: Partial<PrViewerReview> = {}): PrViewerReview {
  return {
    state: 'CHANGES_REQUESTED',
    commitSha: 'sha-1',
    submittedAt: '2026-01-01T00:00:00Z',
    url: 'r',
    ...overrides,
  };
}

function reviewed(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
  return snapshot({ author: 'octo-author', viewer: 'octo-dev', viewerReview: review(), ...overrides });
}

function binding(overrides: Partial<PrBinding> = {}): PrBinding {
  return {
    ...REF,
    source: 'review',
    boundAt: '2026-01-01T00:00:00Z',
    role: 'reviewer',
    autoReview: true,
    autoReviewMax: 3,
    ...overrides,
  };
}

const SETTLED = { busy: false, now: AUTO_REVIEW_SETTLE_MS * 10, headSeenAt: 0 };

describe('autoReviewTrigger', () => {
  const none = new Set<string>();
  it.each([
    ['no review yet', reviewed({ viewerReview: null }), null],
    ['change request, no push since', reviewed({ headSha: 'sha-1' }), null],
    ['change request, pushed since', reviewed({ headSha: 'sha-2' }), 'addressed:sha-2'],
    ['dismissed approval', reviewed({ viewerReview: review({ state: 'DISMISSED' }) }), 'dismissed:sha-1'],
    [
      'approval still standing, pushed since',
      reviewed({ headSha: 'sha-2', viewerReview: review({ state: 'APPROVED' }) }),
      null,
    ],
    [
      're-requested after a push',
      reviewed({ headSha: 'sha-2', viewerReview: review({ state: 'COMMENTED' }), reviewRequestedFromViewer: true }),
      'rerequested:sha-2',
    ],
    [
      're-requested with no push',
      reviewed({ viewerReview: review({ state: 'COMMENTED' }), reviewRequestedFromViewer: true }),
      null,
    ],
    ['draft', reviewed({ headSha: 'sha-2', isDraft: true }), null],
    ['closed', reviewed({ headSha: 'sha-2', state: 'CLOSED' }), null],
    ['merged', reviewed({ headSha: 'sha-2', state: 'MERGED' }), null],
  ])('%s', (_name, read, expected) => {
    expect(autoReviewTrigger(read, none)?.key ?? null).toBe(expected);
  });

  it('skips a trigger already handled and falls through to the next', () => {
    const read = reviewed({ headSha: 'sha-2', reviewRequestedFromViewer: true });
    expect(autoReviewTrigger(read, new Set(['addressed:sha-2']))?.key).toBe('rerequested:sha-2');
    expect(autoReviewTrigger(read, new Set(['addressed:sha-2', 'rerequested:sha-2']))).toBeNull();
  });

  it('fires nothing on the review the turn just posted on the current head', () => {
    const after = reviewed({ headSha: 'sha-2', viewerReview: review({ state: 'APPROVED', commitSha: 'sha-2' }) });
    expect(autoReviewTrigger(after, none)).toBeNull();
  });
});

describe('autoReviewToolRefusal', () => {
  it.each([
    'git push origin feat',
    'gh pr merge 5 --auto',
    'gh pr update-branch 5',
    'gh api -X PUT repos/o/r/pulls/5/update-branch',
    'gh api -X PATCH repos/o/r/git/refs/heads/feat -f sha=abc',
    'gh pr close 5',
    'gh pr edit 5 --title x',
    'gh pr ready 5',
    'gh api graphql -f query="mutation { updatePullRequestBranch(input: {}) { clientMutationId } }"',
    'gh pr view 5 && gh pr close 5',
  ])('refuses %s', command => {
    expect(autoReviewToolRefusal('bash_execute', { command })).not.toBeNull();
  });

  it.each(['gh pr diff 5 -R o/r', 'gh pr view 5 --json files', 'gh pr review 5 --request-changes -b "fix the guard"'])(
    'allows %s',
    command => {
      expect(autoReviewToolRefusal('bash_execute', { command })).toBeNull();
    }
  );

  it('refuses delegating to another conversation', () => {
    expect(autoReviewToolRefusal('session_spawn', {})).not.toBeNull();
  });
});

describe('planAutoReview', () => {
  const pushed = reviewed({ headSha: 'sha-2' });

  it('starts a review with a prompt naming both commits', () => {
    const plan = planAutoReview(binding(), pushed, SETTLED);
    expect(plan).toMatchObject({ kind: 'start', fingerprint: 'addressed:sha-2' });
    if (plan.kind !== 'start') return;
    expect(plan.summary).toBe('changes pushed after your change request on #611');
    expect(plan.prompt).toContain('compare/sha-1...sha-2');
    expect(plan.prompt).toContain('Attempt 1 of 3');
    expect(plan.prompt).toContain('gh pr review 611');
  });

  it('has the turn judge each finding and stay quiet when nothing was fixed after new commits', () => {
    const prompt = autoReviewPrompt(reviewed({ headSha: 'sha-2' }), 'addressed', 1, 3);
    expect(prompt).toContain('First decide whether the new changes address your last review');
    expect(prompt).toContain('Findings may live only in the body');
    expect(prompt).toContain('gh pr checks 611');
    expect(prompt).toContain('not from commit messages');
    expect(prompt).toContain('do NOT post anything on GitHub');
    expect(prompt).toContain('still open at sha-2');
  });

  it('reads every page of inline threads', () => {
    expect(autoReviewPrompt(reviewed({ headSha: 'sha-2' }), 'addressed', 1, 3)).toContain('gh api --paginate repos/');
  });

  it('always posts when the author asked again or the review was dismissed', () => {
    const moved = reviewed({ headSha: 'sha-2' });
    expect(autoReviewPrompt(moved, 'rerequested', 1, 3)).not.toContain('do NOT post anything');
    expect(autoReviewPrompt(moved, 'dismissed', 1, 3)).not.toContain('do NOT post anything');
    expect(autoReviewPrompt(reviewed({ headSha: 'sha-2' }), 'rerequested', 1, 3)).toContain('gh pr review 611');
  });

  it('always posts when the author pushed and also asked again, even though the trigger is addressed', () => {
    const both = reviewed({ headSha: 'sha-2', reviewRequestedFromViewer: true });
    expect(autoReviewTrigger(both, new Set())?.reason).toBe('addressed');
    expect(autoReviewPrompt(both, 'addressed', 1, 3)).not.toContain('do NOT post anything');
  });

  it('does nothing while off, or on an author binding', () => {
    expect(planAutoReview(binding({ autoReview: false }), pushed, SETTLED).kind).toBe('none');
    expect(planAutoReview(binding({ role: 'author' }), pushed, SETTLED).kind).toBe('none');
    expect(planAutoReview(binding({ role: undefined }), pushed, SETTLED).kind).toBe('none');
  });

  it('waits for pushes to settle, then for a running turn', () => {
    const now = 1_000_000;
    expect(planAutoReview(binding(), pushed, { busy: false, now, headSeenAt: now - 1_000 }).kind).toBe('wait');
    expect(planAutoReview(binding(), pushed, { busy: false, now }).kind).toBe('wait');
    expect(planAutoReview(binding(), pushed, { ...SETTLED, busy: true })).toMatchObject({
      kind: 'wait',
      note: 'Waiting for the current turn to finish.',
    });
  });

  it('stops at its budget', () => {
    expect(planAutoReview(binding({ autoReviewAttempts: 3 }), pushed, SETTLED).kind).toBe('exhausted');
  });
});
