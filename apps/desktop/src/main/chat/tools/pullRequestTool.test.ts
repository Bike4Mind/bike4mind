import { describe, expect, it, vi } from 'vitest';
import type { PrRole, PrSummaryEvent } from '@shared/pullRequest';
import type { ReviewTracker } from '../../pr/ReviewTracker';
import { REF, TrackedMonitor, collector, fakeGithub, quietLogger, tempStore } from '../../pr/prTestSupport';
import { setSessionPullRequest } from './pullRequestTool';
import { findTool, toolsForRequest } from './registry';
import type { ToolContext } from './types';

const SESSION = 'session-1';
const OTHER_URL = 'https://github.com/example-org/widgets/pull/700';

function setup(code = true, reviews?: ReviewTracker) {
  const store = tempStore();
  const fake = fakeGithub();
  const out = collector();
  const pushed: PrSummaryEvent[] = [];
  const monitor = new TrackedMonitor({
    store,
    github: fake.github,
    chat: {
      isCode: async () => code,
      project: async () => null,
      archive: async () => undefined,
      isBusy: () => false,
      startAutoFix: async () => ({ ok: false as const, busy: true, error: 'busy' }),
    },
    emit: out.emit,
    emitSummary: event => pushed.push(event),
    logger: quietLogger,
    batchWindowMs: 0,
    reviews,
  });
  const labels: string[] = [];
  // Scoped the way ChatService scopes it: the session comes from the call, never the arguments.
  const context = {
    roots: [],
    signal: new AbortController().signal,
    sessionId: SESSION,
    pullRequests: {
      bind: (target: string, role?: PrRole) => monitor.bindForAgent(SESSION, target, role),
      clear: () => monitor.dismiss(SESSION),
    },
    report: { label: (text: string) => labels.push(text) },
  } as unknown as ToolContext;
  const run = (input: Record<string, unknown>) => setSessionPullRequest.run(input, context);
  return { store, fake, out, pushed, monitor, run, labels };
}

describe('set_session_pull_request', () => {
  it('binds a URL, names it in the result and the row, and pushes the sidebar icon', async () => {
    const { store, fake, out, pushed, monitor, run, labels } = setup();
    expect(await run({ pull_request: REF.url })).toBe(
      `The session's pull request is now example-org/widgets#611 (${REF.url}).`
    );
    await monitor.idle();
    expect(await store.get(SESSION)).toMatchObject({ number: 611, source: 'agent' });
    expect(labels).toEqual(["Set the session's PR to example-org/widgets#611"]);
    expect(out.last()).toMatchObject({ sessionId: SESSION, binding: { number: 611 } });
    expect(pushed).toEqual([
      {
        sessionId: SESSION,
        summary: { number: 611, state: 'open', attention: 'awaitingReview', repo: 'example-org/widgets' },
      },
    ]);
    expect(fake.calls).toEqual(['snapshot']);
    monitor.dispose();
  });

  it('changes a status binding to a pinned reviewer binding without carrying author automation over', async () => {
    const { store, out, pushed, monitor, run } = setup();
    await store.set(SESSION, { ...REF, source: 'agent', role: 'author', boundAt: '', autoFix: true });

    await expect(run({ pull_request: REF.url, role: 'reviewer' })).resolves.toContain('tracking its review');
    await monitor.idle();

    expect(await store.get(SESSION)).toMatchObject({ number: REF.number, role: 'reviewer', source: 'agent' });
    expect((await store.get(SESSION))?.autoFix).toBeUndefined();
    expect(out.last()?.binding?.role).toBe('reviewer');
    expect(pushed.at(-1)?.summary).toMatchObject({ reviewing: true });
    monitor.dispose();
  });

  it('marks the session as the author in the review tracker only for an author binding', async () => {
    const observeBinding = vi.fn();
    const { monitor, run } = setup(true, { observeBinding, dispose: () => undefined } as unknown as ReviewTracker);

    await run({ pull_request: REF.url, role: 'reviewer' });
    await monitor.idle();
    expect(observeBinding).not.toHaveBeenCalled();

    await run({ pull_request: OTHER_URL, role: 'author' });
    await monitor.idle();
    expect(observeBinding).toHaveBeenCalledWith(SESSION, expect.objectContaining({ number: 700 }));
    monitor.dispose();
  });

  it('protects armed auto-merge when changing the role on the same PR', async () => {
    const { store, monitor, run } = setup();
    await store.set(SESSION, { ...REF, source: 'agent', role: 'author', boundAt: '', autoMerge: true });

    await expect(run({ pull_request: REF.url, role: 'reviewer' })).rejects.toThrow(
      'Turn off auto-merge on #611 before changing its role.'
    );
    expect((await store.get(SESSION))?.role).toBe('author');
    monitor.dispose();
  });

  it('replaces a detected PR, resolving #N in its repo', async () => {
    const { store, pushed, monitor, run } = setup();
    await store.set(SESSION, { ...REF, source: 'shell', boundAt: '' });
    expect(await run({ pull_request: '#700' })).toContain('example-org/widgets#700');
    await monitor.idle();
    expect(await store.get(SESSION)).toMatchObject({ number: 700, source: 'agent' });
    expect(pushed.at(-1)).toEqual({
      sessionId: SESSION,
      summary: { number: 700, state: 'open', attention: 'awaitingReview', repo: 'example-org/widgets' },
    });
    monitor.dispose();
  });

  it('refuses in a Chat conversation', async () => {
    const { store, fake, run } = setup(false);
    await expect(run({ pull_request: REF.url })).rejects.toThrow(
      'Pull requests can only be added to a Code conversation.'
    );
    expect(await store.get(SESSION)).toBeNull();
    expect(fake.calls).toEqual([]);
  });

  it('refuses a bad URL, and a bare number with nothing bound to resolve it in', async () => {
    const { store, run } = setup();
    await expect(run({ pull_request: 'https://github.com/example-org/widgets/issues/9' })).rejects.toThrow(
      'That is not a GitHub pull request URL, owner/repo#N, or #N.'
    );
    await expect(run({ pull_request: '#9' })).rejects.toThrow(/No pull request is bound yet/);
    await expect(run({ pull_request: '#0' })).rejects.toThrow('That is not a GitHub pull request URL');
    expect(await store.get(SESSION)).toBeNull();
  });

  it('refuses while auto-merge is armed on a different PR, and binds that same PR', async () => {
    const { store, monitor, run } = setup();
    await store.set(SESSION, { ...REF, source: 'shell', boundAt: '', autoMerge: true });
    await expect(run({ pull_request: OTHER_URL })).rejects.toThrow(
      'Turn off auto-merge on #611 before binding another PR.'
    );
    expect(await store.get(SESSION)).toMatchObject({ number: 611, autoMerge: true });
    expect(await run({ pull_request: REF.url })).toContain('#611');
    await monitor.idle();
    monitor.dispose();
  });

  it('clears through dismiss, dropping the sidebar icon, and a later bind brings both back', async () => {
    const { store, out, pushed, monitor, run, labels } = setup();
    await run({ pull_request: REF.url });
    await monitor.idle();
    expect(await run({ clear: true })).toBe("Cleared the session's pull request; the PR bar is closed.");
    expect(await store.get(SESSION)).toMatchObject({ number: 611, dismissed: true });
    expect(out.last()?.binding).toBeNull();
    expect(labels.at(-1)).toBe("Cleared the session's PR");
    // A dismissed bar has no icon either; see PrMonitor.summaryOf.
    expect(pushed).toEqual([
      {
        sessionId: SESSION,
        summary: { number: 611, state: 'open', attention: 'awaitingReview', repo: 'example-org/widgets' },
      },
      { sessionId: SESSION, summary: null },
    ]);

    await run({ pull_request: REF.url });
    await monitor.idle();
    expect((await store.get(SESSION))?.dismissed).toBe(false);
    expect(pushed.at(-1)).toEqual({
      sessionId: SESSION,
      summary: { number: 611, state: 'open', attention: 'awaitingReview', repo: 'example-org/widgets' },
    });
    monitor.dispose();
  });

  it('refuses to clear while auto-merge is armed', async () => {
    const { store, run } = setup();
    await store.set(SESSION, { ...REF, source: 'shell', boundAt: '', autoMerge: true });
    await expect(run({ clear: true })).rejects.toThrow('Turn off auto-merge before closing this bar.');
  });

  it('asks for exactly one of pull_request and clear', async () => {
    const { run } = setup();
    await expect(run({})).rejects.toThrow('Pass pull_request, or clear: true.');
    await expect(run({ pull_request: REF.url, clear: true })).rejects.toThrow(/not both/);
  });

  it('refuses without a PR monitor', async () => {
    await expect(
      setSessionPullRequest.run({ pull_request: REF.url }, { roots: [], signal: new AbortController().signal })
    ).rejects.toThrow('The PR bar can only be changed in a turn the user typed.');
  });

  it('is offered to a Code session whether or not a user is present', () => {
    const names = (options: Partial<Parameters<typeof toolsForRequest>[0]>) =>
      toolsForRequest({ roots: [], media: false, host: false, ...options }).map(entry => entry.toolSchema.name);
    expect(names({ pullRequest: true, ask: true })).toContain('set_session_pull_request');
    expect(names({ pullRequest: true, ask: false })).toContain('set_session_pull_request');
    expect(names({ pullRequest: false, ask: true })).not.toContain('set_session_pull_request');
    expect(findTool('set_session_pull_request')).toBe(setSessionPullRequest);
    expect(setSessionPullRequest.approval).toBeUndefined();
  });
});
