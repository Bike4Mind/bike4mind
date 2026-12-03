// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assignPersonas } from '@shared/agentPersona';
import type { ReviewStatus } from '@shared/reviewStatus';
import type { AgentView } from '../roster';
import { agentFixture, createThemedMount, el, query } from '../testUtils';
import { QUEST_DONE_LINGER_MS } from './quests';
import { SceneStage } from './SceneStage';
import { TAVERN_SCENE } from '../tavern/tavernScene';
import { chatBackedHostBridge } from '../../../__fixtures__/chatBackedHostBridge';

const TavernView = (props: Omit<ComponentProps<typeof SceneStage>, 'scene'>) => (
  <SceneStage {...props} scene={TAVERN_SCENE} />
);

const onSelect = vi.fn();
const openExternal = vi.fn().mockResolvedValue(undefined);
const themed = createThemedMount();

const PR = { owner: 'acme', repo: 'app', number: 9337, url: 'https://github.com/acme/app/pull/9337' };
const unposted: ReviewStatus = { pr: PR, kind: 'unposted' };
const approved: ReviewStatus = {
  pr: PR,
  kind: 'approved',
  submittedAt: '2026-10-01T01:00:00.000Z',
  url: 'https://github.com/acme/app/pull/9337#pullrequestreview-1',
  stale: false,
};

const renderTavern = (agents: AgentView[]) =>
  themed.render(
    <TavernView
      agents={agents}
      onSelect={onSelect}
      selectedId={null}
      introPlaying={false}
      personas={assignPersonas(agents)}
    />
  );

beforeEach(() => {
  (window as unknown as { b4m: unknown }).b4m = {
    host: chatBackedHostBridge(),
    chat: {
      getSession: vi.fn().mockResolvedValue(null),
      onStreamEvent: vi.fn(() => () => undefined),
      onQueueChanged: vi.fn(() => () => undefined),
    },
    shell: { openExternal },
    pullRequests: { getState: vi.fn().mockResolvedValue(null), onStateChanged: vi.fn(() => () => undefined) },
  };
});

afterEach(() => {
  themed.unmount();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('review seal', () => {
  it("takes the lamp's place on a review child's nameplate only", async () => {
    await renderTavern([
      agentFixture('rev', 'working', { review: { pr: PR, kind: 'reviewing' } }),
      agentFixture('plain'),
    ]);
    const seal = el('orchestrator-review-seal-rev');
    expect(seal.dataset.reviewState).toBe('reviewing');
    expect(el('orchestrator-tavern-name-rev').contains(seal)).toBe(true);
    expect(query('orchestrator-review-seal-plain')).toBeNull();
    expect(el('orchestrator-tavern-name-plain').querySelector('[data-review-state]')).toBeNull();
  });

  it('opens the posted review on GitHub without selecting the agent', async () => {
    await renderTavern([agentFixture('rev', 'done', { review: approved })]);
    const seal = el('orchestrator-review-seal-rev');
    expect(seal.getAttribute('aria-label')).toBe('Approved, PR #9337. Opens on GitHub.');
    await act(async () => seal.click());
    expect(openExternal).toHaveBeenCalledWith(approved.kind === 'approved' ? approved.url : '');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('opens the PR itself when nothing was posted', async () => {
    await renderTavern([agentFixture('rev', 'done', { review: unposted })]);
    await act(async () => el('orchestrator-review-seal-rev').click());
    expect(openExternal).toHaveBeenCalledWith(PR.url);
  });

  it('keeps an unposted review on the quest board past the linger, outlined, with its seal', async () => {
    vi.useFakeTimers();
    await renderTavern([agentFixture('rev', 'working', { review: { pr: PR, kind: 'reviewing' } }), agentFixture('b')]);
    await renderTavern([agentFixture('rev', 'done', { review: unposted }), agentFixture('b')]);
    await act(async () => {
      vi.advanceTimersByTime(QUEST_DONE_LINGER_MS * 2);
    });
    const note = el('orchestrator-tavern-quest-rev');
    expect(note.dataset.held).toBe('true');
    expect(el('orchestrator-quest-review-seal-rev').dataset.reviewState).toBe('unposted');

    // Posted: it is an ordinary finished quest again, long past its linger, so it comes down.
    await renderTavern([agentFixture('rev', 'done', { review: approved }), agentFixture('b')]);
    await act(async () => {
      vi.advanceTimersByTime(QUEST_DONE_LINGER_MS);
    });
    expect(query('orchestrator-tavern-quest-rev')).toBeNull();
  });

  it('shows the seal on a review child in the "+N" overflow list, after the live quests', async () => {
    const working = Array.from({ length: TAVERN_SCENE.map.board.notes }, (_, index) =>
      agentFixture(`w${index}`, 'working')
    );
    await renderTavern([agentFixture('rev', 'done', { review: unposted }), ...working]);
    // Held notes sort after live ones, so the review is the one pushed into the overflow.
    expect(query('orchestrator-tavern-quest-rev')).toBeNull();
    await act(async () => el('orchestrator-tavern-quest-more').click());
    const item = el('orchestrator-tavern-quest-more-item-rev');
    const seal = el('orchestrator-quest-more-review-seal-rev');
    expect(item.contains(seal)).toBe(true);
    expect(seal.dataset.reviewState).toBe('unposted');
    expect(query('orchestrator-quest-more-review-seal-w0')).toBeNull();
  });
});
