import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatToolCall } from '@shared/chat';
import type { PrRef } from '@shared/pullRequest';
import type { ReviewRecordEvent } from '@shared/reviewStatus';
import { GhError } from './gh';
import type { ReviewRead, ReviewReadRequest } from './github';
import { viewerReviewSince } from './github';
import type { PrTimers } from './PrMonitor';
import { ReviewStore } from './ReviewStore';
import { ReviewTracker, type ReviewSessionInfo } from './ReviewTracker';

const STARTED = '2026-12-01T10:00:00.000Z';
const REPO = { owner: 'acme', repo: 'app' };

function shell(command: string, preview: string, status: ChatToolCall['status'] = 'done'): ChatToolCall {
  return { id: `call-${Math.random()}`, name: 'bash_execute', input: { command }, status, preview };
}

const ok = (command: string) => shell(command, `$ ${command}\n(in /repo)\n\n[exit 0]\n[no output]`);

function harness(
  sessions: Record<string, Partial<ReviewSessionInfo>>,
  path: string,
  options: { pausedUntil?: () => number } = {}
) {
  let clock = Date.parse('2026-12-01T12:00:00.000Z');
  const pending: (() => void)[] = [];
  const timers: PrTimers = {
    set: callback => {
      pending.push(callback);
      return callback;
    },
    clear: handle => {
      const at = pending.indexOf(handle as () => void);
      if (at >= 0) pending.splice(at, 1);
    },
  };
  const events: ReviewRecordEvent[] = [];
  let answer: (request: ReviewReadRequest) => ReviewRead | GhError = () => ({ headSha: 'head', prState: 'OPEN' });
  const github = {
    reviews: vi.fn(async (requests: readonly ReviewReadRequest[]) => requests.map(request => answer(request))),
    repositoryAt: vi.fn(async () => REPO),
  };
  const bindings = new Map<string, PrRef>();
  const tracker = new ReviewTracker({
    store: new ReviewStore(path),
    github,
    session: async id => {
      const info = sessions[id];
      return info
        ? {
            sideChat: false,
            createdAt: STARTED,
            // Review intent with no PR named, so a read links; tests about intent set their own.
            title: 'Review the change',
            archived: false,
            workingDirectory: '/repo',
            ...info,
          }
        : null;
    },
    authoredBinding: async id => bindings.get(id) ?? null,
    emit: event => events.push(event),
    logger: { debug: vi.fn(), warn: vi.fn() },
    timers,
    now: () => clock,
    ...(options.pausedUntil && { pausedUntil: options.pausedUntil }),
  });
  return {
    tracker,
    advance(ms: number) {
      clock += ms;
    },
    github,
    events,
    bindings,
    answerWith(next: typeof answer) {
      answer = next;
    },
    last: (sessionId: string) => [...events].reverse().find(event => event.sessionId === sessionId)?.record,
    /** Fire every armed timer once and let whatever it starts settle. */
    async fire() {
      for (const callback of pending.splice(0)) callback();
      await new Promise(resolve => setTimeout(resolve, 20));
    },
    /** Fire, and expect the firing itself to have read GitHub (a new call, not an earlier one). */
    async tick() {
      const before = github.reviews.mock.calls.length;
      await this.fire();
      await vi.waitFor(() => expect(github.reviews.mock.calls.length).toBeGreaterThan(before));
    },
  };
}

describe('ReviewTracker', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'review-tracker-'));
  });
  afterEach(async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('links a sub-session to the PR it reads, resolving a bare number in its repo, then reads GitHub', async () => {
    const h = harness({ child: { parentSessionId: 'root' } }, join(dir, 'r.json'));
    h.tracker.observeToolEnd('child', ok('gh pr diff 42'));
    await vi.waitFor(() => expect(h.last('child')?.target).toMatchObject({ number: 42, source: 'read', ...REPO }));
    expect(h.last('child')?.target.startedAt).toBe(STARTED);

    h.answerWith(() => ({
      headSha: 'head',
      prState: 'OPEN',
      review: { state: 'approved', submittedAt: '2026-12-01T11:00:00.000Z', commit: 'head' },
    }));
    await h.tick();
    expect(h.github.reviews).toHaveBeenCalledWith([{ ref: expect.objectContaining({ number: 42 }), since: STARTED }]);
    // The record is published only after it is saved to disk, which can outlast tick().
    await vi.waitFor(() => expect(h.last('child')?.github?.review?.state).toBe('approved'));
  });

  it('records why a review post failed, and clears it once GitHub has the review', async () => {
    const h = harness({ child: { parentSessionId: 'root' } }, join(dir, 'r.json'));
    const preview =
      '$ gh pr review 42 --approve\n(in /repo)\n\n[stderr]\nGraphQL: Can not approve your own pull request (addPullRequestReview)\n\n[exit 1]';
    h.tracker.observeToolEnd('child', shell('gh pr review 42 --approve', preview));
    await vi.waitFor(() =>
      expect(h.last('child')).toMatchObject({
        target: { number: 42, source: 'posted' },
        failure: { reason: 'Can not approve your own pull request' },
      })
    );
    h.answerWith(() => ({
      headSha: 'head',
      prState: 'OPEN',
      review: { state: 'commented', submittedAt: '2026-12-01T11:00:00.000Z' },
    }));
    await h.tick();
    await vi.waitFor(() => expect(h.last('child')?.failure).toBeUndefined());
  });

  it('marks a post parked at the approval gate, and clears it when the call ends', async () => {
    const h = harness({ child: { parentSessionId: 'root' } }, join(dir, 'r.json'));
    const parked = { ...ok('gh pr review 42 -R acme/app --approve'), status: 'awaiting-approval' as const };
    h.tracker.observeToolStart('child', parked);
    await vi.waitFor(() => expect(h.last('child')?.parked).toBe(true));
    // Another shell call ending meanwhile is not the parked one.
    h.tracker.observeToolEnd('child', ok('ls'));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.last('child')?.parked).toBe(true);
    h.tracker.observeToolEnd('child', { ...parked, status: 'denied', preview: '' });
    await vi.waitFor(() =>
      expect(h.last('child')).toMatchObject({ failure: { reason: 'The command that posts the review was denied.' } })
    );
    expect(h.last('child')?.parked).toBeUndefined();
  });

  it('a post moves the link off a PR the session only read', async () => {
    const h = harness({ child: { parentSessionId: 'root' } }, join(dir, 'r.json'));
    h.tracker.observeToolEnd('child', ok('gh pr view 1'));
    await vi.waitFor(() => expect(h.last('child')?.target.number).toBe(1));
    h.tracker.observeToolEnd('child', ok('gh pr view 2'));
    h.tracker.observeToolEnd('child', ok('gh api repos/acme/app/pulls/3/reviews -f event=APPROVE'));
    await vi.waitFor(() => expect(h.last('child')?.target).toMatchObject({ number: 3, source: 'posted' }));
  });

  it('does not make a reviewer of a session that only reads a PR without review intent', async () => {
    const h = harness(
      {
        fixer: { parentSessionId: 'root', title: '#88 | PR#4661 | realtime session lifetime' },
        addresser: { parentSessionId: 'root', title: 'address review on PR#9' },
        porter: { parentSessionId: 'root', title: 'Port PR#5', brief: 'Port the change in PR#5 to the new API' },
      },
      join(dir, 'r.json')
    );
    for (const id of ['fixer', 'addresser', 'porter']) {
      h.tracker.observeToolEnd(id, ok('gh pr view 4661'));
      h.tracker.turnSettled(id);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(h.events.filter(event => event.record)).toEqual([]);
  });

  it('reads review intent and the PR from the task outcome too', async () => {
    const h = harness(
      { child: { parentSessionId: 'root', title: 'Worker 3', brief: 'Review https://github.com/acme/app/pull/77' } },
      join(dir, 'r.json')
    );
    h.tracker.turnSettled('child');
    await vi.waitFor(() => expect(h.last('child')?.target).toMatchObject({ number: 77, source: 'title' }));
  });

  it('keeps the PR the title names over a later read of another, but follows a post', async () => {
    const h = harness({ child: { parentSessionId: 'root', title: 'Review PR#7' } }, join(dir, 'r.json'));
    h.tracker.observeToolEnd('child', ok('gh pr diff 8'));
    await vi.waitFor(() => expect(h.last('child')?.target).toMatchObject({ number: 7, source: 'title' }));
    h.tracker.observeToolEnd('child', ok('gh pr view 9'));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.last('child')?.target.number).toBe(7);
    h.tracker.observeToolEnd('child', ok('gh pr review 10 --comment -b ok'));
    await vi.waitFor(() => expect(h.last('child')?.target).toMatchObject({ number: 10, source: 'posted' }));
  });

  it('drops the record once the session is bound to that PR as its author', async () => {
    const h = harness({ child: { parentSessionId: 'root', title: 'Review PR#7' } }, join(dir, 'r.json'));
    h.tracker.turnSettled('child');
    await vi.waitFor(() => expect(h.last('child')?.target.number).toBe(7));
    h.tracker.observeBinding('child', { ...REPO, number: 7, url: 'https://github.com/acme/app/pull/7' });
    await vi.waitFor(() => expect(h.last('child')).toBeNull());
    h.tracker.turnSettled('child');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.last('child')).toBeNull();
  });

  it('retries a repo lookup that found nothing after a minute', async () => {
    const h = harness({ child: { parentSessionId: 'root', title: 'Review PR#7' } }, join(dir, 'r.json'));
    h.github.repositoryAt.mockResolvedValueOnce(null as never);
    h.tracker.turnSettled('child');
    // The first lookup waits for the store's initial read from disk.
    await vi.waitFor(() => expect(h.github.repositoryAt).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.last('child')).toBeUndefined();
    h.tracker.turnSettled('child');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.github.repositoryAt).toHaveBeenCalledTimes(1);
    h.advance(61_000);
    h.tracker.turnSettled('child');
    await vi.waitFor(() => expect(h.last('child')?.target.number).toBe(7));
  });

  it("waits out the PR monitor's rate-limit pause", async () => {
    let pausedUntil = Infinity;
    const h = harness({ child: { parentSessionId: 'root' } }, join(dir, 'r.json'), { pausedUntil: () => pausedUntil });
    h.tracker.observeToolEnd('child', ok('gh pr view 42'));
    await vi.waitFor(() => expect(h.last('child')).toBeDefined());
    await h.fire();
    expect(h.github.reviews).not.toHaveBeenCalled();
    pausedUntil = 0;
    h.tracker.turnSettled('child');
    await h.tick();
  });

  it('never tracks a root session, a side chat, or a PR the session authored', async () => {
    const h = harness(
      {
        root: {},
        side: { parentSessionId: 'root', sideChat: true },
        author: { parentSessionId: 'root' },
        creator: { parentSessionId: 'root' },
      },
      join(dir, 'r.json')
    );
    h.bindings.set('author', { ...REPO, number: 42, url: 'https://github.com/acme/app/pull/42' });
    h.tracker.observeToolEnd('root', ok('gh pr review 42 --approve'));
    h.tracker.observeToolEnd('side', ok('gh pr review 42 --approve'));
    h.tracker.observeToolEnd('author', ok('gh pr view 42'));
    h.tracker.observeToolEnd(
      'creator',
      shell('gh pr create --fill', 'https://github.com/acme/app/pull/50\n\n[exit 0]')
    );
    h.tracker.observeToolEnd('creator', ok('gh pr view 50'));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(h.events.filter(event => event.record)).toEqual([]);
  });

  it('falls back to PR#n in the title when a turn ends', async () => {
    const h = harness({ child: { parentSessionId: 'root', title: 'review | PR#7 | thing' } }, join(dir, 'r.json'));
    h.tracker.turnSettled('child');
    await vi.waitFor(() => expect(h.last('child')?.target).toMatchObject({ number: 7, source: 'title' }));
  });

  it('keeps records across a relaunch and does not read an archived child', async () => {
    const path = join(dir, 'r.json');
    const first = harness({ child: { parentSessionId: 'root' } }, path);
    first.tracker.observeToolEnd('child', ok('gh pr view 42'));
    await vi.waitFor(() => expect(first.last('child')).toBeDefined());
    await new Promise(resolve => setTimeout(resolve, 20));

    const second = harness({ child: { parentSessionId: 'root', archived: true } }, path);
    const records = await second.tracker.records();
    expect(records).toEqual([{ sessionId: 'child', record: expect.objectContaining({ target: expect.anything() }) }]);
    expect(await second.tracker.recordOf('child')).toMatchObject({ target: { number: 42 } });
    second.tracker.turnSettled('child');
    await new Promise(resolve => setTimeout(resolve, 20));
    // The armed read fires, but an archived child is skipped, so GitHub is never asked.
    await second.fire();
    expect(second.github.reviews).not.toHaveBeenCalled();
  });
});

describe('viewerReviewSince', () => {
  const node = (login: string, state: string, submittedAt: string) => ({
    author: { login },
    state,
    submittedAt,
    url: `u-${submittedAt}`,
    commit: { oid: 'c' },
  });

  it("takes the viewer's latest submitted review since the start, ignoring drafts and others", () => {
    const nodes = [
      node('me', 'APPROVED', '2026-11-30T00:00:00Z'),
      node('someone', 'APPROVED', '2026-12-02T00:00:00Z'),
      node('Me', 'CHANGES_REQUESTED', '2026-12-02T00:00:00Z'),
      node('me', 'PENDING', '2026-12-03T00:00:00Z'),
    ];
    expect(viewerReviewSince(nodes, 'me', '2026-12-01T00:00:00Z')).toEqual({
      state: 'changes_requested',
      submittedAt: '2026-12-02T00:00:00Z',
      url: 'u-2026-12-02T00:00:00Z',
      commit: 'c',
    });
    expect(viewerReviewSince(nodes.slice(0, 1), 'me', '2026-12-01T00:00:00Z')).toBeUndefined();
  });

  it('reads a dismissed review as posted', () => {
    expect(viewerReviewSince([node('me', 'DISMISSED', '2026-12-02T00:00:00Z')], 'me', '2026-12-01')).toMatchObject({
      state: 'commented',
      dismissed: true,
    });
  });
});

describe('GhError answers', () => {
  it('stops reading a PR GitHub says is not there', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'review-tracker-'));
    const h = harness({ child: { parentSessionId: 'root' } }, join(dir, 'r.json'));
    h.answerWith(() => new GhError('not-found', 'nope'));
    h.tracker.observeToolEnd('child', ok('gh pr view 42'));
    await vi.waitFor(() => expect(h.last('child')).toBeDefined());
    await h.tick();
    h.github.reviews.mockClear();
    await h.fire();
    expect(h.github.reviews).not.toHaveBeenCalled();
    await new Promise(resolve => setTimeout(resolve, 30));
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
});
