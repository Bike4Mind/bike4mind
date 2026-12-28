// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlackConnectorState } from '@shared/connectors';
import { desktopTheme } from '../theme';
import { ConnectorsSettings } from './ConnectorsSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= (() => ({
  matches: false,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
})) as unknown as typeof window.matchMedia;

const BLURB = 'Search and read messages and threads.';
const base: SlackConnectorState = {
  status: 'not-connected',
  error: null,
  workspaceName: null,
  workspaceDomain: null,
  displayName: null,
  connectedAt: null,
  tools: [],
  linked: false,
};
const connected: SlackConnectorState = {
  ...base,
  status: 'connected',
  workspaceName: 'Acme Inc',
  workspaceDomain: 'acme',
  displayName: 'Alex Kim',
  connectedAt: '2026-12-22T12:00:00.000Z',
  tools: ['search_messages', 'read_thread'],
  linked: true,
};

let current: SlackConnectorState;
let push: (state: SlackConnectorState) => void;
const slack = {
  getState: vi.fn(async () => current),
  refresh: vi.fn(async () => undefined),
  connect: vi.fn(async () => undefined),
  reopen: vi.fn(async () => undefined),
  cancel: vi.fn(async () => undefined),
  disconnect: vi.fn(async () => true),
  removeLink: vi.fn(async () => true),
  onChanged: vi.fn((listener: typeof push) => {
    push = listener;
    return () => undefined;
  }),
};
const signIn = vi.fn(async () => undefined);
const openExternal = vi.fn(async () => undefined);
const onOpenMcp = vi.fn();
(window as unknown as { b4m: unknown }).b4m = { connectors: { slack }, auth: { signIn }, shell: { openExternal } };

let root: Root;
let host: HTMLElement;

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const all = (testId: string) =>
  [...document.querySelectorAll(`[data-testid="${testId}"]`)].map(node => node.textContent);
const click = (testId: string) => act(async () => find(testId)!.click());
const row = () => find('connector-row')!;
const buttons = () =>
  [...row().querySelectorAll('button')].map(node => node.getAttribute('aria-label') ?? node.textContent);
const show = (state: Partial<SlackConnectorState>) => act(async () => push({ ...base, ...state }));

async function render(state: Partial<SlackConnectorState>, onConnected?: () => void) {
  current = { ...base, ...state };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <CssVarsProvider theme={desktopTheme}>
        <ConnectorsSettings onOpenMcp={onOpenMcp} onConnected={onConnected} />
      </CssVarsProvider>
    )
  );
}

beforeEach(() => vi.clearAllMocks());
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

describe('the Slack row', () => {
  const NOT_ADDED =
    'Bike4Mind is not added to that Slack workspace yet. Ask your workspace admin to add it, then try again. Admin setup guide ';
  it.each<
    [string, Partial<SlackConnectorState>, { line: string; chips?: string[]; buttons: string[]; notice?: string }]
  >([
    ['checking', { status: 'checking' }, { line: 'Checking connection...', buttons: [] }],
    ['not connected', {}, { line: BLURB, buttons: ['Connect'] }],
    [
      'waiting',
      { status: 'waiting' },
      {
        line: 'Finish in your browser. This page updates when Slack is done.',
        buttons: ['Reopen page', 'Cancel'],
      },
    ],
    [
      'connected',
      connected,
      {
        line: 'Acme Inc \u00b7 acme.slack.com \u00b7 signed in as Alex Kim',
        chips: ['Connected', '2 tools'],
        buttons: ['Slack options', 'Show details'],
      },
    ],
    [
      'connected, one tool and no names',
      { status: 'connected', workspaceName: 'Acme Inc', tools: ['find_user'] },
      { line: 'Acme Inc', chips: ['Connected', '1 tool'], buttons: ['Slack options', 'Show details'] },
    ],
    [
      'needs reconnect',
      { status: 'needs-reconnect', workspaceName: 'Acme Inc' },
      {
        line: 'Reconnect Slack to keep using it.',
        chips: ['Needs reconnect'],
        buttons: ['Reconnect', 'Slack options'],
      },
    ],
    [
      'workspace without Bike4Mind',
      { status: 'workspace-not-installed', error: 'workspace-not-installed' },
      { line: BLURB, chips: ['Not available'], buttons: ['Try again'], notice: NOT_ADDED },
    ],
    [
      'server without a Slack app',
      { status: 'not-set-up' },
      { line: 'This Bike4Mind server has no Slack app yet.', chips: ['Not available'], buttons: ['MCP'] },
    ],
    [
      'cancelled',
      { error: 'cancelled' },
      { line: BLURB, buttons: ['Connect'], notice: 'You cancelled in Slack. Connect again when you are ready.' },
    ],
    [
      'timed out',
      { error: 'timed-out' },
      {
        line: BLURB,
        buttons: ['Try again'],
        notice: 'Did not hear back from Slack. If you finished in the browser, try again.',
      },
    ],
    [
      'linked elsewhere',
      { error: 'already-linked' },
      {
        line: BLURB,
        buttons: ['Try again'],
        notice: 'This Slack account is already linked to another Bike4Mind account.',
      },
    ],
    [
      'failed',
      { error: 'failed' },
      { line: BLURB, buttons: ['Try again'], notice: 'Could not connect to Slack. Try again.' },
    ],
    [
      'status unknown',
      { error: 'check-failed' },
      { line: BLURB, buttons: ['Try again'], notice: 'Could not reach Bike4Mind to check Slack. Try again.' },
    ],
    [
      'too many tries',
      { error: 'too-many-tries' },
      { line: BLURB, buttons: ['Try again'], notice: 'Too many tries. Wait a few minutes, then try again.' },
    ],
    [
      'older server',
      { status: 'server-outdated', error: 'server-outdated' },
      {
        line: 'This Bike4Mind server needs an update before Desktop can connect Slack.',
        chips: ['Not available'],
        buttons: [],
      },
    ],
    [
      'linked workspace without Bike4Mind',
      { status: 'workspace-not-installed', linked: true },
      { line: BLURB, chips: ['Not available'], buttons: ['Try again', 'Slack options'], notice: NOT_ADDED },
    ],
    [
      'linked on a server without a Slack app',
      { status: 'not-set-up', linked: true },
      {
        line: 'This Bike4Mind server has no Slack app yet.',
        chips: ['Not available'],
        buttons: ['Slack options', 'MCP'],
      },
    ],
    [
      'removed without Slack',
      { error: 'removed-unconfirmed' },
      {
        line: BLURB,
        buttons: ['Connect'],
        notice:
          'The link is removed from Bike4Mind. Slack did not confirm ending the access; you can end it in your Slack app settings.',
      },
    ],
    ['signed out', { status: 'signed-out' }, { line: 'Sign in to Bike4Mind to connect Slack.', buttons: ['Sign in'] }],
  ])('%s', async (_state, state, expected) => {
    await render(state);
    expect(find('connector-line')!.textContent).toBe(expected.line);
    expect([...all('connector-status-chip'), ...all('connector-tools-chip')]).toEqual(expected.chips ?? []);
    expect(buttons()).toEqual(expected.buttons);
    expect(find('connector-notice')?.textContent ?? undefined).toBe(expected.notice);
    expect(row().querySelector('button:disabled')).toBeNull();
    const described = row().getAttribute('aria-describedby');
    expect(described ? document.getElementById(described)!.textContent : '').toBe((expected.chips ?? []).join(''));
  });

  it('connects, opens the page again, cancels and signs in through the bridge', async () => {
    await render({});
    await click('connector-connect-btn');
    expect(slack.connect).toHaveBeenCalledTimes(1);
    await show({ status: 'waiting' });
    await click('connector-reopen-btn');
    await click('connector-cancel-btn');
    expect(slack.reopen).toHaveBeenCalledTimes(1);
    expect(slack.cancel).toHaveBeenCalledTimes(1);
    await show({ status: 'signed-out' });
    await click('connector-signin-btn');
    expect(signIn).toHaveBeenCalledTimes(1);
  });

  it('checks again, instead of connecting, when only the check failed', async () => {
    await render({ error: 'check-failed' });
    slack.refresh.mockClear();
    await click('connector-connect-btn');
    expect(slack.refresh).toHaveBeenCalledTimes(1);
    expect(slack.connect).not.toHaveBeenCalled();
  });

  it('asks the server on opening and whenever the window gets focus', async () => {
    await render({});
    expect(slack.refresh).toHaveBeenCalledTimes(1);
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(slack.refresh).toHaveBeenCalledTimes(2);
  });

  it('turns connected by itself, says so, and leaves the keyboard on the new control', async () => {
    await render({});
    find('connector-connect-btn')!.focus();
    await show({ status: 'waiting' });
    expect(document.activeElement).toBe(find('connector-reopen-btn'));
    await show(connected);
    expect(document.activeElement).toBe(find('connector-menu-btn'));
    expect(find('connectors-live')!.textContent).toBe('Slack connected to Acme Inc.');
  });

  it.each<[string, boolean, Partial<SlackConnectorState>]>([
    ['cancelled', true, connected],
    ['failed', false, { ...connected, error: 'failed' }],
  ])('does not announce a connection after a reconnect that was %s', async (_name, cancel, after) => {
    await render(connected);
    await click('connector-menu-btn');
    await click('connector-reconnect-item');
    await show({ status: 'waiting' });
    if (cancel) await click('connector-cancel-btn');
    await show(after);
    expect(find('connectors-live')!.textContent).toBe('');
  });

  it('announces the next connection after a cancelled one', async () => {
    await render({});
    await click('connector-connect-btn');
    await show({ status: 'waiting' });
    await click('connector-cancel-btn');
    await show({});
    await click('connector-connect-btn');
    await show({ status: 'waiting' });
    await show(connected);
    expect(find('connectors-live')!.textContent).toBe('Slack connected to Acme Inc.');
  });

  describe('leading on once connected', () => {
    const onConnected = vi.fn();
    const waiting = { status: 'waiting' } as const;

    it('leads on once, after a connect begun here', async () => {
      await render({}, onConnected);
      await click('connector-connect-btn');
      await show(waiting);
      expect(onConnected).not.toHaveBeenCalled();
      await show(connected);
      expect(onConnected).toHaveBeenCalledTimes(1);
      await show({ ...connected, displayName: 'Alex' });
      await show({ status: 'needs-reconnect' });
      await show(connected);
      expect(onConnected).toHaveBeenCalledTimes(1);
    });

    it.each<[string, Partial<SlackConnectorState>[]]>([
      ['a failure', [waiting, { error: 'failed' }]],
      ['a time-out, even when Slack answers late', [waiting, { error: 'timed-out' }, waiting, connected]],
      ['a reconnect that failed', [waiting, { ...connected, error: 'failed' }]],
    ])('stays after %s', async (_name, states) => {
      await render({ status: 'needs-reconnect' }, onConnected);
      await click('connector-connect-btn');
      for (const state of states) await show(state);
      expect(onConnected).not.toHaveBeenCalled();
    });

    it('stays after a cancelled reconnect, which leaves Slack connected', async () => {
      await render(connected, onConnected);
      await click('connector-menu-btn');
      await click('connector-reconnect-item');
      await show(waiting);
      await click('connector-cancel-btn');
      await show(connected);
      expect(onConnected).not.toHaveBeenCalled();
    });

    it('stays when the connect was begun elsewhere', async () => {
      await render({}, onConnected);
      await show(waiting);
      await show(connected);
      expect(onConnected).not.toHaveBeenCalled();
    });

    it('leads on after a second try', async () => {
      await render({}, onConnected);
      await click('connector-connect-btn');
      await show(waiting);
      await show({ error: 'failed' });
      await click('connector-connect-btn');
      await show(waiting);
      await show(connected);
      expect(onConnected).toHaveBeenCalledTimes(1);
    });
  });

  it('does not take the keyboard from somewhere else', async () => {
    await render({ status: 'waiting' });
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    await show(connected);
    expect(document.activeElement).toBe(field);
  });

  it('reconnects and disconnects from the menu, and announces only a disconnect that happened', async () => {
    await render(connected);
    await click('connector-menu-btn');
    expect(find('connector-disconnect-item')!.closest('[data-agent-no-drive]')).not.toBeNull();
    await click('connector-reconnect-item');
    expect(slack.connect).toHaveBeenCalledTimes(1);

    slack.disconnect.mockResolvedValueOnce(false);
    await click('connector-menu-btn');
    await click('connector-disconnect-item');
    expect(find('connectors-live')!.textContent).toBe('');
    await show({ ...connected, error: 'disconnect-failed' });
    expect(find('connector-notice')!.textContent).toBe('Could not disconnect Slack. Try again.');

    await click('connector-menu-btn');
    await click('connector-disconnect-item');
    expect(find('connectors-live')!.textContent).toBe('Slack disconnected.');
  });

  it('offers to remove the link here only when Slack did not confirm', async () => {
    await render({ ...connected, error: 'disconnect-failed' });
    expect(find('connector-remove-btn')).toBeNull();
    await show({ ...connected, error: 'disconnect-unconfirmed' });
    expect(find('connector-notice')!.textContent).toContain('Slack did not confirm ending this access');
    expect(find('connector-remove-btn')!.hasAttribute('data-agent-no-drive')).toBe(true);
    await click('connector-remove-btn');
    expect(slack.removeLink).toHaveBeenCalledTimes(1);
    expect(find('connectors-live')!.textContent).toBe('Slack link removed from Bike4Mind.');
  });

  it('offers only Disconnect in the menu when it needs a reconnect', async () => {
    await render({ status: 'needs-reconnect' });
    await click('connector-menu-btn');
    expect(find('connector-reconnect-item')).toBeNull();
    expect(find('connector-disconnect-item')).not.toBeNull();
  });

  it('lists the tools and the date in its details', async () => {
    await render(connected);
    await click('connector-expand-btn');
    expect(all('connector-tool-chip')).toEqual(['search_messages', 'read_thread']);
    expect(find('connector-details')!.textContent).toContain('Connected Dec 22, 2026.');
  });

  it('keeps the connect control away from the app tools', async () => {
    await render({});
    expect(find('connector-connect-btn')!.hasAttribute('data-agent-no-drive')).toBe(true);
  });

  it('opens the admin guide in the browser and leads to MCP', async () => {
    await render({ status: 'workspace-not-installed' });
    await click('connector-admin-guide-link');
    expect(openExternal).toHaveBeenCalledWith('https://docs.bike4mind.com/features/integrations/slack-admin-guide');
    await click('connectors-mcp-link');
    expect(onOpenMcp).toHaveBeenCalledTimes(1);
  });
});
