// @vitest-environment jsdom
import type { ChatModelOption } from '@shared/chat';
import type { AppInfo } from '@shared/ipc';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isMac } from '../platform';
import { useSessionCopy } from '../useSessionCopy';
import { AgentDevMenu, agentDevActions, agentDevShortcutOf } from './AgentDevMenu';
import type { AgentDebugFacts, AgentView } from './roster';
import { agentFixture, createThemedMount, el } from './testUtils';

const appInfo: AppInfo = {
  appVersion: '0.42.1',
  electronVersion: '44.0.0',
  nodeVersion: '24.0.0',
  chromeVersion: '140.0.0',
  homeDirectory: '/Users/someone',
  buildChannel: 'stable',
  platform: 'darwin',
  arch: 'arm64',
  osVersion: '26.6',
};
const models: ChatModelOption[] = [{ id: 'claude-sonnet-5-5', name: 'Sonnet', backend: 'anthropic' }];

const fullDebug: AgentDebugFacts = {
  status: 'processing',
  effort: 'high',
  approvalMode: 'ask',
  workingFolder: '/Users/someone/dev/repo',
  messageCount: 3,
};
const full = agentFixture('6751c0ffee1234567890abcd', 'working', {
  parentId: 'root0000000000000000000a',
  title: 'Lake sync retry backoff',
  model: 'claude-sonnet-5-5',
  branch: 'fix/lake-backoff',
  pr: { number: 12, repo: 'owner/repo', state: 'open' },
  debug: fullDebug,
});
const bare = agentFixture('bare', 'done', { debug: { effort: 'default', approvalMode: 'ask', messageCount: 0 } });

const themed = createThemedMount();
let writeText: ReturnType<typeof vi.fn>;
let revealSessionFolder: ReturnType<typeof vi.fn>;

function Harness({
  agent,
  presenting = false,
  onGoToParent,
}: {
  agent: AgentView;
  presenting?: boolean;
  onGoToParent?: () => void;
}) {
  const { copyText, engineOf, notifyFailure, toast } = useSessionCopy(models);
  const actions = agentDevActions({
    agent,
    agents: [agent],
    tools: { copyText, engineOf, notifyFailure },
    presenting,
    onGoToParent,
  });
  return (
    <>
      <AgentDevMenu agentId={agent.id} actions={actions} />
      {toast}
    </>
  );
}

const openMenu = () => act(async () => el('orchestrator-peek-more-btn').click());
const choose = async (testId: string) => {
  await openMenu();
  await act(async () => el(testId).click());
};
const disabled = (testId: string) => el(testId).getAttribute('aria-disabled') === 'true';

beforeEach(() => {
  writeText = vi.fn(async () => undefined);
  revealSessionFolder = vi.fn(async () => true);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  Object.assign(window, { b4m: { getAppInfo: vi.fn(async () => appInfo), chat: { revealSessionFolder } } });
});

afterEach(() => themed.unmount());

describe('AgentDevMenu', () => {
  it('labels the menu with the short id and copies the full one', async () => {
    await themed.render(<Harness agent={full} />);
    expect(el('orchestrator-peek-more-btn').getAttribute('aria-label')).toBe('More actions');
    await openMenu();
    expect(el('orchestrator-peek-more-label').textContent).toBe('Session 6751c0ff...90abcd');
    await act(async () => el('orchestrator-peek-copy-id-btn').click());
    expect(writeText).toHaveBeenCalledWith('6751c0ffee1234567890abcd');
    expect(el('session-copy-toast').textContent).toContain('Session ID copied');
  });

  it('copies the debug block with the parent chain and the folder under ~', async () => {
    await themed.render(<Harness agent={full} />);
    await choose('orchestrator-peek-copy-debug-btn');
    const text = String(writeText.mock.calls[0]?.[0]);
    expect(text).toContain('Title: Lake sync retry backoff');
    expect(text).toContain('Parent chain: root0000000000000000000a (orchestrator) > 6751c0ffee1234567890abcd');
    expect(text).toContain('State: working (processing)');
    expect(text).toContain('Engine: anthropic');
    expect(text).toContain('Working folder: ~/dev/repo');
    expect(text).toContain('PR: https://github.com/owner/repo/pull/12');
    expect(text).not.toContain('/Users/someone');
    expect(text).not.toContain('seed');
    expect(el('session-copy-toast').textContent).toContain('Debug info copied');
  });

  it('copies the session engine and the model that ran instead of the model provider', async () => {
    const other = agentFixture('6751c0ffee1234567890abcd', 'working', {
      model: 'claude-sonnet-5-5',
      debug: { ...fullDebug, engine: 'codex', ranModel: 'gpt-5.5' },
    });
    await themed.render(<Harness agent={other} />);
    await choose('orchestrator-peek-copy-debug-btn');
    const text = String(writeText.mock.calls[0]?.[0]);
    expect(text).toContain('Engine: codex');
    expect(text).toContain('Model: gpt-5.5 (selected: claude-sonnet-5-5)');
  });

  it('takes the engine from the provider of the model that ran when the session names none', async () => {
    const other = agentFixture('6751c0ffee1234567890abcd', 'working', {
      model: 'gpt-4o',
      debug: { ...fullDebug, ranModel: 'claude-sonnet-5-5' },
    });
    await themed.render(<Harness agent={other} />);
    await choose('orchestrator-peek-copy-debug-btn');
    const text = String(writeText.mock.calls[0]?.[0]);
    expect(text).toContain('Engine: anthropic');
    expect(text).toContain('Model: claude-sonnet-5-5 (selected: gpt-4o)');
  });

  it('leaves the title out of the debug block in Presenter mode', async () => {
    await themed.render(<Harness agent={full} presenting />);
    await choose('orchestrator-peek-copy-debug-btn');
    expect(String(writeText.mock.calls[0]?.[0])).not.toContain('Title:');
  });

  it('copies the parent chain, branch name and PR link', async () => {
    await themed.render(<Harness agent={full} />);
    await choose('orchestrator-peek-copy-chain-btn');
    expect(writeText).toHaveBeenLastCalledWith('root0000000000000000000a (orchestrator) > 6751c0ffee1234567890abcd');
    await choose('orchestrator-peek-copy-branch-btn');
    expect(writeText).toHaveBeenLastCalledWith('fix/lake-backoff');
    await choose('orchestrator-peek-copy-pr-btn');
    expect(writeText).toHaveBeenLastCalledWith('https://github.com/owner/repo/pull/12');
    expect(el('session-copy-toast').textContent).toContain('PR link copied');
  });

  it('shows what an agent lacks as disabled rather than hiding it', async () => {
    await themed.render(<Harness agent={bare} />);
    await openMenu();
    expect(disabled('orchestrator-peek-copy-id-btn')).toBe(false);
    expect(disabled('orchestrator-peek-copy-chain-btn')).toBe(false);
    expect(disabled('orchestrator-peek-copy-branch-btn')).toBe(true);
    expect(disabled('orchestrator-peek-copy-pr-btn')).toBe(true);
    expect(disabled('orchestrator-peek-reveal-btn')).toBe(true);
    expect(disabled('orchestrator-peek-parent-btn')).toBe(true);
  });

  it('disables the PR link for a PR with no known repo, and reveal for a remote host', async () => {
    await themed.render(
      <Harness
        agent={{
          ...full,
          pr: { number: 12, state: 'open' },
          debug: { ...fullDebug, hostId: 'devbox' },
        }}
      />
    );
    await openMenu();
    expect(disabled('orchestrator-peek-copy-pr-btn')).toBe(true);
    expect(disabled('orchestrator-peek-reveal-btn')).toBe(true);
  });

  it('reveals the working folder by session id, and says so when it cannot', async () => {
    await themed.render(<Harness agent={full} />);
    await choose('orchestrator-peek-reveal-btn');
    expect(revealSessionFolder).toHaveBeenCalledWith('6751c0ffee1234567890abcd');

    revealSessionFolder.mockResolvedValueOnce(false);
    await choose('orchestrator-peek-reveal-btn');
    expect(el('session-copy-toast').textContent).toContain("Couldn't open the folder");
  });

  it('goes to the parent when one is given', async () => {
    const onGoToParent = vi.fn();
    await themed.render(<Harness agent={full} onGoToParent={onGoToParent} />);
    await choose('orchestrator-peek-parent-btn');
    expect(onGoToParent).toHaveBeenCalledTimes(1);
  });

  it('says so when the clipboard refuses', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    await themed.render(<Harness agent={full} />);
    await choose('orchestrator-peek-copy-id-btn');
    expect(el('session-copy-toast').textContent).toContain("Couldn't copy to the clipboard");
  });
});

describe('agentDevShortcutOf', () => {
  const mod = isMac ? { metaKey: true } : { ctrlKey: true };
  const key = (init: KeyboardEventInit, target: EventTarget = document.body) => {
    const event = new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true, ...init });
    let result: ReturnType<typeof agentDevShortcutOf>;
    target.addEventListener('keydown', listener, { once: true });
    target.dispatchEvent(event);
    function listener(heard: Event) {
      result = agentDevShortcutOf(heard as KeyboardEvent);
    }
    return result!;
  };

  it('reads Mod+C as the id and Mod+Shift+C as the debug info', () => {
    expect(key(mod)).toBe('id');
    expect(key({ ...mod, shiftKey: true, key: 'C' })).toBe('debug');
  });

  it('ignores a plain C, Alt, the other modifier and typing in a field', () => {
    expect(key({})).toBeUndefined();
    expect(key({ ...mod, altKey: true })).toBeUndefined();
    expect(key(isMac ? { ctrlKey: true } : { metaKey: true })).toBeUndefined();
    const field = document.createElement('input');
    document.body.appendChild(field);
    expect(key(mod, field)).toBeUndefined();
    field.remove();
  });
});
