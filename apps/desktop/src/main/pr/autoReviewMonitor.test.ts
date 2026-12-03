import { describe, expect, it } from 'vitest';
import type { ChatAutomaticOrigin, ChatToolCall } from '@shared/chat';
import type { PrBinding, PrSnapshot } from '@shared/pullRequest';
import { AUTO_REVIEW_SETTLE_MS } from './autoReview';
import { REF, TrackedMonitor, collector, fakeGithub, quietLogger, snapshot, tempStore } from './prTestSupport';

const SESSION = 'session-1';

const theirs = (overrides: Partial<PrSnapshot> = {}): PrSnapshot =>
  snapshot({
    author: 'octo-author',
    viewer: 'octo-dev',
    headSha: 'sha-2',
    viewerReview: { state: 'CHANGES_REQUESTED', commitSha: 'sha-1', submittedAt: '2026-01-01T00:00:00Z', url: 'r' },
    reviewRequestedFromViewer: false,
    ...overrides,
  });

const reviewing: PrBinding = {
  ...REF,
  source: 'review',
  boundAt: '',
  lastState: 'OPEN',
  role: 'reviewer',
  autoReview: true,
  autoReviewMax: 3,
};

function setup(initial: PrSnapshot = theirs(), { busy = false, accept = true } = {}) {
  const store = tempStore();
  const fake = fakeGithub(initial);
  const out = collector();
  const started: { prompt: string; origin: ChatAutomaticOrigin }[] = [];
  const clock = { now: 1_000_000 };
  const state = { busy, accept };
  const monitor = new TrackedMonitor({
    store,
    github: fake.github,
    chat: {
      isCode: async () => true,
      project: async () => null,
      archive: async () => undefined,
      isBusy: () => state.busy,
      startAutoFix: async (_sessionId, prompt, origin) => {
        if (!state.accept) return { ok: false, busy: true, error: 'busy' };
        started.push({ prompt, origin });
        return { ok: true };
      },
    },
    emit: out.emit,
    logger: quietLogger,
    batchWindowMs: 0,
    now: () => clock.now,
    timers: { set: () => 0, clear: () => undefined },
  });
  return { store, fake, out, monitor, started, clock, state };
}

function shell(command: string, preview = `$ ${command}\n\n[exit 0]`): ChatToolCall {
  return { id: 'call-1', name: 'bash_execute', status: 'done', input: { command }, preview } as unknown as ChatToolCall;
}

describe('PrMonitor reviewer role', () => {
  it("marks someone else's PR bound from a review as the reviewer's", async () => {
    const { store, monitor } = setup();
    await store.set(SESSION, { ...REF, source: 'review', boundAt: '' });
    await monitor.refresh(SESSION);
    await monitor.idle();
    expect((await store.get(SESSION))?.role).toBe('reviewer');
    monitor.dispose();
  });

  it('keeps the author bar for your own PR and refuses auto review there', async () => {
    const { store, monitor } = setup(theirs({ author: 'octo-dev' }));
    await store.set(SESSION, { ...REF, source: 'manual', boundAt: '' });
    await monitor.refresh(SESSION);
    await monitor.idle();
    expect((await store.get(SESSION))?.role).toBe('author');
    expect(await monitor.setOption(SESSION, 'autoReview', true)).toMatchObject({ ok: false });
    monitor.dispose();
  });

  it("keeps a PR found from the session's own push as the author's", async () => {
    const { store, monitor } = setup();
    await store.set(SESSION, { ...REF, source: 'shell', boundAt: '' });
    await monitor.refresh(SESSION);
    await monitor.idle();
    expect((await store.get(SESSION))?.role).toBe('author');
    monitor.dispose();
  });

  it('marks the sidebar summary of a reviewed PR, and not of your own', async () => {
    const { store, monitor } = setup();
    await store.set(SESSION, { ...REF, source: 'review', boundAt: '' });
    await monitor.refresh(SESSION);
    await monitor.idle();
    expect((await monitor.summaries())[0]?.summary).toMatchObject({ number: 611, reviewing: true });
    monitor.dispose();

    const own = setup(theirs({ author: 'octo-dev' }));
    await own.store.set(SESSION, { ...REF, source: 'manual', boundAt: '' });
    await own.monitor.refresh(SESSION);
    await own.monitor.idle();
    expect((await own.monitor.summaries())[0]?.summary?.reviewing).toBeUndefined();
    own.monitor.dispose();
  });

  it('refuses auto-fix on a reviewer binding', async () => {
    const { store, monitor } = setup();
    await store.set(SESSION, { ...reviewing, autoReview: false });
    expect(await monitor.setOption(SESSION, 'autoFix', true)).toMatchObject({ ok: false });
    expect((await store.get(SESSION))?.autoFix).toBeFalsy();
    monitor.dispose();
  });

  it('binds the PR a gh pr review posted to', async () => {
    const { store, monitor } = setup();
    monitor.observeToolEnd(SESSION, shell(`gh pr review ${REF.url} --approve -b "looks good"`));
    await monitor.idle();
    expect(await store.get(SESSION)).toMatchObject({ number: 611, source: 'review', role: 'reviewer' });
    monitor.dispose();
  });

  it('does not bind from a review that failed, or over an open PR of its own', async () => {
    const { store, monitor } = setup();
    monitor.observeToolEnd(SESSION, shell(`gh pr review ${REF.url} --approve`, '[stderr]\nnope\n[exit 1]'));
    await monitor.idle();
    expect(await store.get(SESSION)).toBeNull();

    const own: PrBinding = {
      ...REF,
      number: 700,
      url: `${REF.url.replace(/611$/, '700')}`,
      source: 'shell',
      boundAt: '',
      lastState: 'OPEN',
    };
    await store.set(SESSION, own);
    monitor.observeToolEnd(SESSION, shell(`gh pr review ${REF.url} --approve`));
    await monitor.idle();
    expect((await store.get(SESSION))?.number).toBe(700);
    monitor.dispose();
  });
});

describe('PrMonitor auto review', () => {
  it('waits for the head to settle, then starts one review turn', async () => {
    const { store, monitor, started, out, clock } = setup();
    await store.set(SESSION, reviewing);
    await monitor.refresh(SESSION);
    await monitor.idle();
    expect(started).toHaveLength(0);
    expect(out.last().autoReview.status).toBe('waiting');

    clock.now += AUTO_REVIEW_SETTLE_MS;
    await monitor.refresh(SESSION);
    await monitor.idle();
    expect(started).toHaveLength(1);
    expect(started[0].origin).toEqual({
      kind: 'auto-review',
      prUrl: REF.url,
      prNumber: 611,
      summary: 'changes pushed after your change request on #611',
    });
    expect(await store.get(SESSION)).toMatchObject({ autoReviewAttempts: 1, autoReviewHandled: ['addressed:sha-2'] });
    expect(out.last().autoReview.status).toBe('started');

    await monitor.refresh(SESSION);
    await monitor.idle();
    expect(started).toHaveLength(1);
    monitor.dispose();
  });

  it('re-reviews a dismissed approval', async () => {
    const { store, monitor, started, clock } = setup(
      theirs({
        headSha: 'sha-1',
        viewerReview: { state: 'DISMISSED', commitSha: 'sha-1', submittedAt: '2026-01-01T00:00:00Z', url: 'r' },
      })
    );
    await store.set(SESSION, reviewing);
    await monitor.refresh(SESSION);
    clock.now += AUTO_REVIEW_SETTLE_MS;
    await monitor.refresh(SESSION);
    await monitor.idle();
    expect(started.map(entry => entry.origin.summary)).toEqual(['approval dismissed on #611']);
    monitor.dispose();
  });

  it('fires nothing once its own review lands on the current head', async () => {
    const { store, fake, monitor, started, clock } = setup();
    await store.set(SESSION, reviewing);
    await monitor.refresh(SESSION);
    clock.now += AUTO_REVIEW_SETTLE_MS;
    await monitor.refresh(SESSION);
    await monitor.idle();
    fake.answer(
      theirs({
        viewerReview: { state: 'APPROVED', commitSha: 'sha-2', submittedAt: '2026-01-02T00:00:00Z', url: 'r2' },
      })
    );
    monitor.turnSettled(SESSION);
    await monitor.refresh(SESSION);
    await monitor.idle();
    expect(started).toHaveLength(1);
    monitor.dispose();
  });

  it('gives the attempt back when the turn cannot start', async () => {
    const { store, monitor, started, out, clock } = setup(theirs(), { accept: false });
    await store.set(SESSION, reviewing);
    await monitor.refresh(SESSION);
    clock.now += AUTO_REVIEW_SETTLE_MS;
    await monitor.refresh(SESSION);
    await monitor.idle();
    expect(started).toHaveLength(0);
    const stored = await store.get(SESSION);
    expect(stored?.autoReviewAttempts ?? 0).toBe(0);
    expect(stored?.autoReviewHandled ?? []).toEqual([]);
    expect(out.last().autoReview.status).toBe('waiting');
    monitor.dispose();
  });

  it('stops at its budget and says so', async () => {
    const { store, monitor, started, out, clock } = setup();
    await store.set(SESSION, { ...reviewing, autoReviewAttempts: 3 });
    await monitor.refresh(SESSION);
    clock.now += AUTO_REVIEW_SETTLE_MS;
    await monitor.refresh(SESSION);
    await monitor.idle();
    expect(started).toHaveLength(0);
    expect(out.last().autoReview.status).toBe('exhausted');
    monitor.dispose();
  });

  it('turns off with the bar', async () => {
    const { store, monitor } = setup();
    await store.set(SESSION, reviewing);
    await monitor.dismiss(SESSION);
    expect((await store.get(SESSION))?.autoReview).toBe(false);
    monitor.dispose();
  });
});
