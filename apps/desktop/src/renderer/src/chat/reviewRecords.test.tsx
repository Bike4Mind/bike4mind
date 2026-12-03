// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { ChatSessionSummary } from '@shared/chat';
import type { ReviewRecord, ReviewRecordEvent } from '@shared/reviewStatus';
import { buildRoster } from './orchestrator/roster';
import { renderSidebar } from './prRenderSupport';
import { applyReviewEvents, reviewStatusForAgent, reviewStatusForSession, useReviewRecords } from './reviewRecords';

const RECORD: ReviewRecord = {
  target: {
    owner: 'acme',
    repo: 'app',
    number: 611,
    url: 'https://github.com/acme/app/pull/611',
    startedAt: '2026-10-01T00:00:00.000Z',
    source: 'posted',
  },
};

describe('applyReviewEvents', () => {
  it('returns the same map when nothing changed, and drops a cleared record', () => {
    const start = applyReviewEvents(new Map(), [{ sessionId: 's', record: RECORD }]);
    expect(applyReviewEvents(start, [{ sessionId: 's', record: { ...RECORD } }])).toBe(start);
    expect(applyReviewEvents(start, [{ sessionId: 's', record: null }]).has('s')).toBe(false);
  });
});

describe('reviewStatusForAgent', () => {
  it('is reviewing while the agent works or waits, unposted once it stops', () => {
    expect(reviewStatusForAgent(RECORD, 'working')?.kind).toBe('reviewing');
    expect(reviewStatusForAgent(RECORD, 'needs-you')?.kind).toBe('reviewing');
    expect(reviewStatusForAgent(RECORD, 'done')?.kind).toBe('unposted');
    expect(reviewStatusForAgent(undefined, 'done')).toBeUndefined();
  });

  it('gives the sidebar the same answer for the same agent state', () => {
    const session = { id: 's', workerTask: undefined, lastOutcome: undefined };
    expect(reviewStatusForSession(RECORD, session, 'processing')?.kind).toBe('reviewing');
    expect(reviewStatusForSession(RECORD, session, 'needs-action')?.kind).toBe('reviewing');
    expect(reviewStatusForSession(RECORD, session, undefined)?.kind).toBe('unposted');
  });

  it('treats a finished child whose reply is unread as stopped, on both surfaces', () => {
    const session = { id: 's', workerTask: undefined, lastOutcome: undefined };
    const unread = new Set(['s']);
    expect(reviewStatusForSession(RECORD, session, 'needs-action', unread)?.kind).toBe('unposted');
    expect(reviewStatusForAgent(RECORD, 'needs-you', true)?.kind).toBe('unposted');
  });

  it('keeps a child waiting on an approval or a decision reviewing', () => {
    // An approval parks the turn, so no finished reply is unread.
    expect(reviewStatusForSession(RECORD, { id: 's' }, 'needs-action', new Set())?.kind).toBe('reviewing');
    expect(reviewStatusForAgent(RECORD, 'needs-you', false)?.kind).toBe('reviewing');
    // A task decision keeps it going even with its reply unread.
    expect(reviewStatusForAgent(RECORD, 'needs-you', true, true)?.kind).toBe('reviewing');
    // A parked review post still reads as failed.
    expect(reviewStatusForAgent({ ...RECORD, parked: true }, 'needs-you', false)?.kind).toBe('failed');
  });
});

describe('buildRoster', () => {
  it("sets a review child's status and leaves others without one", () => {
    const child = (id: string) =>
      ({
        id,
        title: id,
        model: 'm',
        mode: 'code',
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
        messageCount: 1,
        origin: { parentSessionId: 'root', depth: 1, seedPrompt: '' },
      }) as ChatSessionSummary;
    const agents = buildRoster({
      sessions: [{ ...child('root'), origin: undefined }, child('reviewer'), child('builder')],
      statuses: new Map(),
      activity: new Map(),
      prSummaries: new Map(),
      reviews: new Map([['reviewer', RECORD]]),
      rootId: 'root',
    });
    expect(agents.find(agent => agent.id === 'reviewer')?.review).toMatchObject({ kind: 'unposted' });
    const unread = buildRoster({
      sessions: [{ ...child('root'), origin: undefined }, child('reviewer')],
      statuses: new Map([['reviewer', 'needs-action' as const]]),
      activity: new Map(),
      prSummaries: new Map(),
      reviews: new Map([['reviewer', RECORD]]),
      unreadReplies: new Set(['reviewer']),
      rootId: 'root',
    });
    expect(unread[0]).toMatchObject({ state: 'needs-you', review: { kind: 'unposted' } });
    expect(agents.find(agent => agent.id === 'builder')).not.toHaveProperty('review');
  });
});

describe('the sidebar review chip', () => {
  it("shows a session's review from main's records", async () => {
    let push: ((event: ReviewRecordEvent) => void) | undefined;
    (window as unknown as { b4m: unknown }).b4m = {
      pullRequests: {
        getReviews: vi.fn().mockResolvedValue([{ sessionId: 'session-1', record: RECORD }]),
        onReviewChanged: vi.fn((listener: (event: ReviewRecordEvent) => void) => {
          push = listener;
          return () => undefined;
        }),
      },
    };
    const seen: number[] = [];
    function Probe() {
      seen.push(useReviewRecords().size);
      return null;
    }
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => root.render(<Probe />));
    await act(async () => undefined);
    expect(seen.at(-1)).toBe(1);

    const markup = renderSidebar(undefined);
    expect(markup).toContain('data-testid="session-review-chip"');
    expect(markup).toContain('data-review-state="unposted"');
    expect(markup).toContain('>not posted<');
    expect(markup).toContain('PR #611');
    expect(renderSidebar(undefined, 'processing')).toContain('data-review-state="reviewing"');

    await act(async () => push?.({ sessionId: 'session-1', record: null }));
    expect(renderSidebar(undefined)).not.toContain('session-review-chip');
    act(() => root.unmount());
  });
});
