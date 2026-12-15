// @vitest-environment jsdom
import { chatBackedHostBridge } from '../../__fixtures__/chatBackedHostBridge';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assignPersonas } from '@shared/agentPersona';
import type { ChatHeldRelay, ChatStreamEvent } from '@shared/chat';
import { NeedsYouStrip } from './NeedsYouStrip';
import type { AgentView } from './roster';
import { agentFixture, createThemedMount, el, query } from './testUtils';

let streamListener: ((event: ChatStreamEvent) => void) | null = null;
const chat = {
  getSession: vi.fn(),
  getHeldRelays: vi.fn(),
  resolveHeldRelay: vi.fn(),
  regenerateReply: vi.fn(),
  onStreamEvent: vi.fn((listener: (event: ChatStreamEvent) => void) => {
    streamListener = listener;
    return () => {
      streamListener = null;
    };
  }),
};
const onOpenDetails = vi.fn();
const themed = createThemedMount();

const heldFor = (sessionId: string, id: string): ChatHeldRelay => ({
  id,
  sessionId,
  text: `held ${id}`,
  heldAt: '2026-10-01T00:00:00.000Z',
  reason: 'other-project',
  relay: { fromSessionId: 'x', fromTitle: 'Sender', hops: 1 },
});

const child = agentFixture('c', 'working', { title: 'Child' });
const grandchild = agentFixture('g', 'needs-you', { title: 'Grandchild', parentId: 'c', depth: 2 });
const failed = agentFixture('f', 'failed', { title: 'Failed one' });

const render = (agents: AgentView[]) =>
  themed.render(<NeedsYouStrip agents={agents} personas={new Map()} rootTitle="Quest" onOpenDetails={onOpenDetails} />);

const flush = () => act(async () => undefined);

beforeEach(() => {
  vi.clearAllMocks();
  streamListener = null;
  chat.getSession.mockImplementation(async (id: string) =>
    id === 'f'
      ? {
          messages: [
            { id: 'p', role: 'user', content: 'go', createdAt: '2026-10-01' },
            { id: 'r', role: 'assistant', content: '', error: 'Network down', createdAt: '2026-10-01' },
          ],
        }
      : { messages: [] }
  );
  chat.getHeldRelays.mockImplementation(async (id: string) => (id === 'g' ? [heldFor('g', 'h1')] : []));
  chat.resolveHeldRelay.mockResolvedValue(undefined);
  (window as unknown as { b4m: unknown }).b4m = { host: chatBackedHostBridge(), chat };
});

afterEach(() => themed.unmount());

describe('NeedsYouStrip', () => {
  it('offers Continue for an agent paused on its turn budget', async () => {
    chat.getSession.mockResolvedValue({
      messages: [
        { id: 'p', role: 'user', content: 'go', createdAt: '2026-10-01' },
        { id: 'r', role: 'assistant', content: '', stopReason: 'tool_turn_limit', createdAt: '2026-10-01' },
      ],
    });
    await render([agentFixture('t', 'paused', { title: 'Paused one', parentId: 'c', depth: 2 }), child]);
    await flush();
    expect(el('decision-card').dataset.kind).toBe('stopped');
  });

  it('lists every descendant decision flat, each with the path to who asked', async () => {
    await render([child, grandchild, failed]);
    await flush();
    const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="decision-card"]')];
    // Shallowest first: the failed direct child before the grandchild, whatever the roster order.
    expect(cards.map(card => `${card.dataset.sessionId}:${card.dataset.kind}`)).toEqual(['f:error', 'g:held-relay']);
    expect(el('orchestrator-needs-you-strip-title').textContent).toBe('Needs you (2)');
    expect(cards[1].querySelector('[data-testid="decision-card-path"]')?.textContent).toBe(
      'Quest > Child > Grandchild'
    );
    // A working agent's transcript is never read.
    expect(chat.getSession).not.toHaveBeenCalledWith('c');
  });

  it('resolves a grandchild held relay and drops it on the refetch', async () => {
    await render([child, grandchild]);
    await flush();
    chat.getHeldRelays.mockResolvedValue([]);
    await act(async () => el('held-relay-deliver-btn').click());
    await flush();
    expect(chat.resolveHeldRelay).toHaveBeenCalledWith('g', 'h1', true);
    expect(query('orchestrator-needs-you-strip')).toBeNull();
  });

  it('picks up a held relay pushed while the agent already needs the user, reading only that agent', async () => {
    chat.getHeldRelays.mockResolvedValue([]);
    await render([grandchild, failed]);
    await flush();
    expect(document.querySelector('[data-decision-id="held:h2"]')).toBeNull();
    chat.getHeldRelays.mockClear();
    chat.getSession.mockClear();
    chat.getHeldRelays.mockResolvedValue([heldFor('g', 'h2')]);
    await act(async () => streamListener?.({ type: 'held-relays', sessionId: 'g', held: [heldFor('g', 'h2')] }));
    await flush();
    expect(document.querySelector('[data-decision-id="held:h2"]')).not.toBeNull();
    expect(chat.getHeldRelays.mock.calls).toEqual([['g']]);
    expect(chat.getSession.mock.calls).toEqual([['g']]);
  });

  it('hides what was read under an older state until the refetch lands', async () => {
    await render([grandchild]);
    await flush();
    expect(el('decision-card').dataset.decisionId).toBe('held:h1');
    chat.getHeldRelays.mockReturnValue(new Promise<ChatHeldRelay[]>(() => undefined));
    await render([{ ...grandchild, updatedAt: '2026-10-02T00:00:00.000Z' }]);
    await flush();
    expect(query('decision-card')).toBeNull();
  });

  it('clears a read failure once no agent is waiting', async () => {
    chat.getSession.mockRejectedValue(new Error('disk gone'));
    await render([grandchild]);
    await flush();
    expect(el('orchestrator-needs-you-strip-error').textContent).toBe('disk gone');
    await render([{ ...grandchild, state: 'working' }]);
    await flush();
    expect(query('orchestrator-needs-you-strip')).toBeNull();
  });

  it('puts the longest waiting first among agents at the same depth', async () => {
    const older = agentFixture('o', 'needs-you', { title: 'Older', updatedAt: '2026-10-01T00:00:00.000Z' });
    const newer = agentFixture('n', 'needs-you', { title: 'Newer', updatedAt: '2026-10-03T00:00:00.000Z' });
    chat.getHeldRelays.mockImplementation(async (id: string) => [heldFor(id, `h-${id}`)]);
    await render([newer, older]);
    await flush();
    const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="decision-card"]')];
    expect(cards.map(card => card.dataset.sessionId)).toEqual(['o', 'n']);
  });

  describe('answered elsewhere', () => {
    it('keeps a decision open while its re-read fails, and after the next read succeeds', async () => {
      await render([failed]);
      await flush();
      chat.getSession.mockRejectedValueOnce(new Error('read failed'));
      const reread = { ...failed, updatedAt: '2026-10-02T00:00:00.000Z' };
      await render([reread]);
      await flush();
      expect(el('orchestrator-needs-you-strip-error').textContent).toBe('read failed');
      expect(query('decision-card-answered-elsewhere')).toBeNull();
      expect(el('decision-card-retry-btn')).toBeTruthy();

      await render([{ ...reread, updatedAt: '2026-10-03T00:00:00.000Z' }]);
      await flush();
      expect(query('orchestrator-needs-you-strip-error')).toBeNull();
      expect(query('decision-card-answered-elsewhere')).toBeNull();
      expect(el('decision-card-retry-btn')).toBeTruthy();
    });

    it('hides the older read while the re-read after a failed one is in flight', async () => {
      await render([failed]);
      await flush();
      chat.getSession.mockRejectedValueOnce(new Error('read failed'));
      const keyB = { ...failed, updatedAt: '2026-10-02T00:00:00.000Z' };
      await render([keyB]);
      await flush();
      expect(el('decision-card-retry-btn')).toBeTruthy();

      let finish: (value: unknown) => void = () => undefined;
      chat.getSession.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
      await render([{ ...keyB, updatedAt: '2026-10-03T00:00:00.000Z' }]);
      await flush();
      expect(query('decision-card')).toBeNull();

      await act(async () => finish({ messages: [] }));
      expect(el('decision-card-answered-elsewhere')).toBeTruthy();
    });

    it('opens a decision flagged as answered elsewhere again when it comes back', async () => {
      await render([failed]);
      await flush();
      vi.useFakeTimers();
      chat.getSession.mockResolvedValueOnce({ messages: [] });
      await render([{ ...failed, updatedAt: '2026-10-02T00:00:00.000Z' }]);
      await flush();
      expect(el('decision-card-answered-elsewhere')).toBeTruthy();

      await render([{ ...failed, updatedAt: '2026-10-03T00:00:00.000Z' }]);
      await flush();
      expect(query('decision-card-answered-elsewhere')).toBeNull();
      expect(el('decision-card-retry-btn')).toBeTruthy();
      await act(async () => vi.advanceTimersByTime(4000));
      expect(el('decision-card-retry-btn')).toBeTruthy();
    });

    afterEach(() => vi.useRealTimers());

    it('keeps a decision answered elsewhere up for 4 seconds, saying so, then drops it', async () => {
      await render([child, grandchild, failed]);
      await flush();
      vi.useFakeTimers();
      // Retried from the agent's own chat: it is working again, and its card goes from the refetched set.
      await render([child, grandchild, { ...failed, state: 'working' }]);
      const ghost = document.querySelector<HTMLElement>('[data-session-id="f"]');
      expect(ghost?.querySelector('[data-testid="decision-card-answered-elsewhere"]')?.textContent).toBe(
        '\u2713Answered elsewhere'
      );
      expect(el('orchestrator-needs-you-strip-title').textContent).toBe('Needs you (1)');

      await act(async () => vi.advanceTimersByTime(3999));
      expect(document.querySelector('[data-session-id="f"]')).not.toBeNull();
      await act(async () => vi.advanceTimersByTime(1));
      expect(document.querySelector('[data-session-id="f"]')).toBeNull();
    });

    it('drops the count from the title while only an answered-elsewhere card is left', async () => {
      await render([failed]);
      await flush();
      vi.useFakeTimers();
      await render([{ ...failed, state: 'working' }]);
      expect(el('decision-card-answered-elsewhere')).toBeTruthy();
      expect(el('orchestrator-needs-you-strip-title').textContent).toBe('Needs you');
    });

    it('closes the card at once on an answer given here', async () => {
      chat.regenerateReply.mockResolvedValue({ ok: true, messageId: 'm' });
      await render([failed]);
      await flush();
      await act(async () => el('decision-card-retry-btn').click());
      await render([{ ...failed, state: 'working' }]);
      await flush();
      expect(query('decision-card-answered-elsewhere')).toBeNull();
      expect(query('orchestrator-needs-you-strip')).toBeNull();
    });

    it('says so when a Retry finds the turn already running', async () => {
      chat.regenerateReply.mockResolvedValue({ ok: false, busy: true, error: 'This conversation is still replying.' });
      await render([failed]);
      await flush();
      vi.useFakeTimers();
      await act(async () => el('decision-card-retry-btn').click());
      expect(el('decision-card-answered-elsewhere')).toBeTruthy();
      await render([{ ...failed, state: 'working' }]);
      expect(el('decision-card-answered-elsewhere')).toBeTruthy();
      await act(async () => vi.advanceTimersByTime(4000));
      expect(query('orchestrator-needs-you-strip')).toBeNull();
    });

    it('does not mistake a decision still being re-read for one answered elsewhere', async () => {
      await render([grandchild]);
      await flush();
      chat.getHeldRelays.mockReturnValue(new Promise<ChatHeldRelay[]>(() => undefined));
      await render([{ ...grandchild, updatedAt: '2026-10-02T00:00:00.000Z' }]);
      await flush();
      expect(query('decision-card-answered-elsewhere')).toBeNull();
    });
  });

  it('uses the persona name the stage gives an agent', async () => {
    const personas = assignPersonas([
      { id: 'g', createdAt: grandchild.createdAt, title: grandchild.title, seedPrompt: grandchild.seedPrompt },
    ]);
    await themed.render(
      <NeedsYouStrip agents={[grandchild]} personas={personas} rootTitle="Quest" onOpenDetails={onOpenDetails} />
    );
    await flush();
    expect(el('decision-card-asker').textContent).toBe(personas.get('g')?.label);
  });

  it('shows a read failure instead of an empty strip', async () => {
    chat.getSession.mockRejectedValue(new Error('disk gone'));
    await render([grandchild]);
    await flush();
    expect(el('orchestrator-needs-you-strip-error').textContent).toBe('disk gone');
  });
});
