// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PrBarState } from '@shared/pullRequest';
import { AgentPrLinkContext } from './AgentPrDetails';
import { AgentPrIndicator } from './AgentPrIndicator';
import { createThemedMount, el, query } from './testUtils';

const REF = { owner: 'acme', repo: 'app', number: 42, url: 'https://github.com/acme/app/pull/42' };
const state = (sessionId: string): PrBarState => ({
  sessionId,
  binding: { ...REF, source: 'shell', boundAt: '' },
  snapshot: {
    ...REF,
    title: 'feat: ladder',
    author: 'octo-dev',
    state: 'OPEN',
    isDraft: false,
    headRefName: `branch-of-${sessionId}`,
    headSha: 'sha-1',
    baseRefName: 'main',
    baseSha: 'base-1',
    additions: 3,
    deletions: 1,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'BLOCKED',
    reviewDecision: 'REVIEW_REQUIRED',
    autoMergeArmed: false,
    checks: [{ name: 'Build', bucket: 'pass', required: true }],
    repoSettings: { autoMergeAllowed: false, allowedMethods: ['squash'] },
    viewer: 'octo-dev',
    fetchedAt: 0,
  },
  gh: 'ok',
  refreshing: false,
  autoFix: { status: 'off', attempts: 0, max: 5 },
  autoReview: { status: 'off', attempts: 0, max: 5 },
  autoMerge: { mode: null },
});

const themed = createThemedMount();
const api = {
  getState: vi.fn(async (id: string) => state(id)),
  refresh: vi.fn(),
  dismiss: vi.fn(),
  setOption: vi.fn(async () => ({ ok: true as const })),
  onStateChanged: vi.fn(() => () => undefined),
};
const onOpen = vi.fn();
const openLink = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  (window as unknown as { b4m: unknown }).b4m = { pullRequests: api, shell: { openExternal: vi.fn() } };
});
afterEach(() => themed.unmount());

const hover = async () => {
  await act(async () => {
    el('orchestrator-pr-indicator').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await new Promise(done => setTimeout(done, 300));
  });
};

it('shows the details popup for its own session on hover, with a usable CI menu', async () => {
  await themed.render(
    <AgentPrLinkContext.Provider value={openLink}>
      <AgentPrIndicator agentId="agent-7" pr={{ number: 42, state: 'open' }} onOpen={onOpen} />
    </AgentPrLinkContext.Provider>
  );
  expect(api.getState).not.toHaveBeenCalled();
  await hover();
  const card = el('orchestrator-pr-card');
  expect(card.dataset.sessionId).toBe('agent-7');
  expect(api.getState).toHaveBeenCalledWith('agent-7');
  expect(card.textContent).toContain('Pull request');
  expect(card.textContent).toContain('feat: ladder');
  expect(el('pr-bar-branch').textContent).toBe('branch-of-agent-7');

  await act(async () => el('pr-bar-ci-btn').click());
  const menu = el('pr-ci-menu');
  await act(async () => {
    card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: menu }));
  });
  expect(query('orchestrator-pr-card')).not.toBeNull();
  await act(async () => el('pr-ci-autofix-checkbox').click());
  expect(api.setOption).toHaveBeenCalledWith('agent-7', 'autoFix', true);
  expect(query('orchestrator-pr-card')).not.toBeNull();
  expect(onOpen).not.toHaveBeenCalled();

  await act(async () => {
    el('orchestrator-pr-card').dispatchEvent(
      new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })
    );
  });
  expect(query('orchestrator-pr-card')).toBeNull();
});

it('keeps the popup content bounded: wrapping title, no dialog-only close, no tooltip width cap', async () => {
  await themed.render(<AgentPrIndicator agentId="agent-7" pr={{ number: 42, state: 'open' }} onOpen={onOpen} />);
  await hover();
  const card = el('orchestrator-pr-card');
  expect(query('orchestrator-pr-close')).toBeNull();
  expect(query('pr-bar-refresh-btn')).toBeNull();
  expect(query('pr-bar-open-btn')).toBeNull();
  expect(query('pr-bar-dismiss-btn')).toBeNull();
  const title = el('orchestrator-pr-title');
  const style = getComputedStyle(title);
  expect(style.whiteSpace).not.toBe('nowrap');
  expect(style.overflow).toBe('hidden');
  expect(card.contains(title)).toBe(true);
  expect(getComputedStyle(card.closest('[role="tooltip"]')!).maxWidth).toBe('none');
});

it('opens the details dialog on click and closes the hover popup', async () => {
  await themed.render(<AgentPrIndicator agentId="agent-7" pr={{ number: 42, state: 'open' }} onOpen={onOpen} />);
  await hover();
  await act(async () => el('orchestrator-pr-indicator').click());
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(query('orchestrator-pr-card')).toBeNull();
});
