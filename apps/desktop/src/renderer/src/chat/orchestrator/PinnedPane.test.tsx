// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chatBackedHostBridge } from '../../__fixtures__/chatBackedHostBridge';
import { PinnedPane } from './PinnedPane';
import { renderOrchestratorView } from './viewRegistry';
import { sessionFixture } from './sessionFixture';
import { createThemedMount, el, query } from './testUtils';

const themed = createThemedMount();
const openExternal = vi.fn(async () => undefined);
const getState = vi.fn();
const openSession = vi.fn();
const url = 'https://github.com/example/app/pull/42';

beforeEach(() => {
  vi.clearAllMocks();
  getState.mockResolvedValue({ snapshot: { url } });
  Object.assign(window, {
    b4m: {
      host: chatBackedHostBridge(),
      shell: { openExternal },
      pullRequests: { getState },
      chat: {
        getSession: vi.fn().mockResolvedValue(null),
        onStreamEvent: vi.fn(() => () => undefined),
        onQueueChanged: vi.fn(() => () => undefined),
      },
    },
  });
});
afterEach(() => themed.unmount());

it.each([
  ['table', 'example/app'],
  ['transit', 'example/app'],
  ['table', undefined],
  ['transit', undefined],
] as const)(
  'opens a pinned agent PR in the system browser from the %s view with repo %s',
  async (view, repo) => {
    await themed.render(
      <PinnedPane
        rootId="other"
        view={view}
        label="Other run"
        source={{
          sessions: [sessionFixture('other'), sessionFixture('worker', 'other')],
          statuses: new Map(),
          prSummaries: new Map([['worker', { state: 'open', number: 42, repo }]]),
        }}
        renderView={renderOrchestratorView}
        onOpenSession={openSession}
        presenting={false}
        settled={false}
      />
    );
    await act(async () => el('orchestrator-pr-indicator').click());
    expect(openExternal).toHaveBeenCalledWith(url);
    if (repo) expect(getState).not.toHaveBeenCalled();
    else expect(getState).toHaveBeenCalledWith('worker');
    expect(openSession).not.toHaveBeenCalled();
    expect(query('orchestrator-pr-dialog')).toBeNull();
  }
);
