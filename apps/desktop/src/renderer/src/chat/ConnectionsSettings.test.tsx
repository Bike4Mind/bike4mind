// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostConnectionState, HostInstallResult, HostUninstallResult } from '@shared/hostConnection';
import { act } from 'react';
import { chatBackedHostBridge, fakeHostInfo } from '../__fixtures__/chatBackedHostBridge';
import {
  allByTestId,
  byTestId,
  click,
  DESKTOP_VERSION,
  mountHostUi,
  settle,
  textOf,
  type MountedHostUi,
} from '../__fixtures__/mountHostUi';
import { hostOperations } from '../host/hostOperations';
import { ConnectionsSettings, connectionsAttention, connectionsSummary } from './ConnectionsSettings';

const HOST_ID = 'devbox';
const failure = {
  kind: 'sshFailed',
  detail: 'Connection failed',
  stderrTail: 'Permission denied (publickey).',
} as const;
const current: HostConnectionState = {
  status: 'connected',
  info: {
    ...fakeHostInfo(HOST_ID),
    hostVersion: DESKTOP_VERSION,
    account: { userId: 'u1', environmentUrl: 'https://app.example.com' },
  },
  latencyMs: 30,
};

let mounted: MountedHostUi | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

async function mountWith(state: HostConnectionState | null, extra: Parameters<typeof chatBackedHostBridge>[0] = {}) {
  const bridge = chatBackedHostBridge({
    remote: state ? { hostId: HOST_ID, label: 'devbox', state } : undefined,
    aliases: state ? [{ alias: 'devbox', hostId: HOST_ID }] : [],
    descriptions: { devbox: { alias: 'devbox', hostname: 'dev.example.com', user: 'sam', port: 2222 } },
    ...extra,
  });
  mounted = await mountHostUi(<ConnectionsSettings />, bridge);
  await settle();
  return bridge;
}

const primaryShown = () =>
  allByTestId('connections-host')
    .flatMap(row => Array.from(row.querySelectorAll<HTMLElement>('[data-testid^="connections-action-"][data-primary]')))
    .map(button => button.dataset.testid);

const actionsShown = () =>
  allByTestId('connections-host')
    .flatMap(row => Array.from(row.querySelectorAll<HTMLElement>('[data-testid^="connections-action-"]')))
    .map(button => button.dataset.testid?.replace('connections-action-', '').replace('-btn', ''))
    .filter(Boolean);

/** A source run of this Desktop's release on the machine: a different build, never ordered against it. */
const DIFFERENT_BUILD = `${DESKTOP_VERSION}-dev.g1a2b3c4.dirty`;
const differentBuild: HostConnectionState = {
  ...current,
  info: { ...current.info, hostVersion: DIFFERENT_BUILD },
};
const BUSY: HostInstallResult = {
  status: 'confirmationRequired',
  work: { kind: 'sessions', sessions: [{ sessionId: 's1', status: 'processing', backgroundJobs: 0 }] },
};

const LOCAL = 'local';
const localRow = () => allByTestId('connections-host').find(row => row.dataset.hostId === LOCAL) ?? null;
const localOlder: HostConnectionState = {
  status: 'connected',
  info: { ...fakeHostInfo(LOCAL), hostVersion: '1.0.0' },
  latencyMs: 0,
};

describe('this computer in Connections', () => {
  it('shows no local row while the local host is connected at this version, as the in-process host always is', async () => {
    await mountWith(current);
    expect(localRow()).toBeNull();
    expect(allByTestId('connections-host')).toHaveLength(1);
  });

  it('installs the local daemon without the consent dialog', async () => {
    const bridge = await mountWith(null, { local: { status: 'needsInstall' } });
    expect(localRow()?.dataset.status).toBe('needsInstall');
    expect(actionsShown()).toEqual(['install']);
    expect(byTestId('connections-empty')).toBeNull();
    await click('connections-action-install-btn');
    expect(byTestId('host-install-consent')).toBeNull();
    expect(bridge.management.installs).toEqual([LOCAL]);
  });

  it('shows the install main starts on its own, then its failure with the reason and Install', async () => {
    const bridge = await mountWith(null, { local: { status: 'needsInstall' } });
    const emit = (attempt: number, progress: Parameters<typeof bridge.management.emitProgress>[0]['progress']) =>
      act(async () =>
        bridge.management.emitProgress({ hostId: LOCAL, attempt, startedBy: 'app', kind: 'install', progress })
      );
    await emit(1, { phase: 'uploading', sentBytes: 50, totalBytes: 100 });
    expect(textOf('connections-host-status')).toBe('Installing');
    expect(actionsShown()).toEqual([]);
    await emit(1, {
      phase: 'failed',
      failure: { kind: 'hashMismatch', detail: 'b4m-host.tgz does not match its manifest', stderrTail: '' },
    });
    expect(textOf('connections-host-operation')).toMatch(/did not match/);
    expect(actionsShown()).toEqual(['install']);
    await act(async () => hostOperations.dismiss(LOCAL));
  });

  it('shows one red block when the install main started failed and left the host failed', async () => {
    const failure = {
      kind: 'hashMismatch',
      detail: 'b4m-host.tgz does not match its manifest',
      stderrTail: '',
    } as const;
    const bridge = await mountWith(null, {
      local: { status: 'failed', failure: { kind: 'daemonStartTimeout', detail: 'no answer', stderrTail: '' } },
    });
    await act(async () =>
      bridge.management.emitProgress({
        hostId: LOCAL,
        attempt: 1,
        startedBy: 'app',
        kind: 'install',
        progress: { phase: 'failed', failure },
      })
    );
    expect(byTestId('connections-host-operation')).not.toBeNull();
    expect(byTestId('connections-host-failure')).toBeNull();
    await act(async () => hostOperations.dismiss(LOCAL));
  });

  it('still asks before a local update that would stop running work, and forces only on yes', async () => {
    const bridge = await mountWith(null, { local: localOlder });
    bridge.management.updateResults = [
      {
        status: 'confirmationRequired',
        work: { kind: 'sessions', sessions: [{ sessionId: 's1', status: 'processing', backgroundJobs: 0 }] },
      },
      { status: 'installed', version: DESKTOP_VERSION, restarted: true },
    ];
    expect(actionsShown()).toEqual(['update']);
    await click('connections-action-update-btn');
    expect(bridge.management.updates).toEqual([{ hostId: LOCAL, force: false }]);
    expect(textOf('host-update-confirm-work')).toContain('1 session is running');
    await click('host-update-confirm-btn');
    expect(bridge.management.updates[1]).toEqual({ hostId: LOCAL, force: true });
  });

  it("offers this Desktop's version for a local daemon of a different build, through the update path", async () => {
    const bridge = await mountWith(null, {
      local: { status: 'connected', info: { ...fakeHostInfo(LOCAL), hostVersion: DIFFERENT_BUILD }, latencyMs: 0 },
    });
    expect(localRow()?.dataset.status).toBe('connected');
    expect(textOf('connections-host-detail')).toBe(
      `This machine has a different build of ${DESKTOP_VERSION} (${DIFFERENT_BUILD}). This Desktop is ${DESKTOP_VERSION}.`
    );
    expect(actionsShown()).toEqual(['installDesktopBuild']);
    await click('connections-action-installDesktopBuild-btn');
    expect(bridge.management.updates).toEqual([{ hostId: LOCAL, force: false }]);
    expect(bridge.management.installs).toEqual([]);
  });

  it('shows a local runtime failure in its own words, never telling the user to install Node.js', async () => {
    await mountWith(null, {
      local: { status: 'failed', failure: { kind: 'nodeMissing', detail: 'spawn failed', stderrTail: '' } },
    });
    const text = textOf('connections-host-failure');
    expect(text).toMatch(/ships with this app is missing/);
    expect(text).not.toMatch(/Node\.js is not installed/);
    expect(actionsShown()).toEqual([]);
  });
});

describe('Connections page', () => {
  it('shows nothing remote when only the local host exists', async () => {
    await mountWith(null);
    expect(allByTestId('connections-host')).toHaveLength(0);
    expect(byTestId('connections-empty')).not.toBeNull();
  });

  it.each<[string, HostConnectionState, string[]]>([
    ['connected', current, ['reconnect', 'disconnect', 'uninstall']],
    ['needs install', { status: 'needsInstall' }, ['install', 'remove']],
    ['needs sign-in', { status: 'needsSignIn' }, ['signIn', 'disconnect', 'uninstall', 'remove']],
    ['offline', { status: 'offline', reason: 'unreachable', lastSeenAt: null }, ['reconnect', 'uninstall', 'remove']],
    ['failed', { status: 'failed', failure }, ['reconnect', 'uninstall', 'remove']],
    ['connecting', { status: 'connecting' }, ['disconnect']],
  ])('renders the right actions for a %s host', async (_name, state, expected) => {
    await mountWith(state);
    expect(actionsShown()).toEqual(expected);
  });

  describe('uninstall', () => {
    const busy: HostUninstallResult = {
      status: 'confirmationRequired',
      work: { kind: 'sessions', sessions: [{ sessionId: 's1', status: 'processing', backgroundJobs: 0 }] },
    };

    it('asks first, and cancelling uninstalls nothing', async () => {
      const bridge = await mountWith(current);
      await click('connections-action-uninstall-btn');
      expect(textOf('host-uninstall-confirm')).toContain('Uninstall from devbox?');
      expect(textOf('host-uninstall-confirm')).toContain('~/.b4m/host');
      await click('host-uninstall-cancel-btn');
      expect(byTestId('host-uninstall-confirm')).toBeNull();
      expect(bridge.management.uninstalls).toEqual([]);
    });

    it('keeps the dialog open while the uninstall runs, since cancelling could not stop it', async () => {
      const bridge = await mountWith(current);
      let finish: (result: HostUninstallResult) => void = () => {};
      bridge.uninstall = () => new Promise(resolve => (finish = resolve));
      await click('connections-action-uninstall-btn');
      await click('host-uninstall-confirm-btn');
      expect(byTestId('host-uninstall-cancel-btn')?.hasAttribute('disabled')).toBe(true);
      await click('host-uninstall-cancel-btn');
      expect(byTestId('host-uninstall-confirm')).not.toBeNull();
      await act(async () => finish({ status: 'uninstalled' }));
      expect(byTestId('host-uninstall-confirm')).toBeNull();
    });

    it('does not lock the dialog for an unrelated running operation, and disables confirm', async () => {
      const bridge = await mountWith(current);
      await click('connections-action-uninstall-btn');
      let finish: (result: HostInstallResult) => void = () => {};
      bridge.update = () => new Promise(resolve => (finish = resolve));
      await act(async () => void hostOperations.update(HOST_ID, false));
      expect(byTestId('host-uninstall-confirm-btn')?.hasAttribute('disabled')).toBe(true);
      expect(byTestId('host-uninstall-cancel-btn')?.hasAttribute('disabled')).toBe(false);
      await click('host-uninstall-cancel-btn');
      expect(byTestId('host-uninstall-confirm')).toBeNull();
      await act(async () => finish({ status: 'installed', version: 'test', restarted: true }));
      await act(async () => hostOperations.dismiss(HOST_ID));
    });

    it('uninstalls on yes and closes the dialog', async () => {
      const bridge = await mountWith(current);
      await click('connections-action-uninstall-btn');
      await click('host-uninstall-confirm-btn');
      expect(bridge.management.uninstalls).toEqual([{ hostId: HOST_ID, force: false }]);
      expect(byTestId('host-uninstall-confirm')).toBeNull();
    });

    it('shows the work it would stop and forces only on a second yes', async () => {
      const bridge = await mountWith(current);
      bridge.management.uninstallResults = [busy, { status: 'uninstalled' }];
      await click('connections-action-uninstall-btn');
      await click('host-uninstall-confirm-btn');
      expect(textOf('host-uninstall-confirm-work')).toContain('1 session is running on it. Uninstalling stops them.');
      await click('host-uninstall-confirm-btn');
      expect(bridge.management.uninstalls).toEqual([
        { hostId: HOST_ID, force: false },
        { hostId: HOST_ID, force: true },
      ]);
      expect(byTestId('host-uninstall-confirm')).toBeNull();
    });

    it('shows a failure with the command that removes the install by hand', async () => {
      const bridge = await mountWith(current);
      const detail =
        "Could not stop the host on devbox, so its files were left in place. To remove it by hand, run: ssh devbox 'rm'";
      bridge.management.uninstallResults = [
        { status: 'failed', failure: { kind: 'installFailed', detail, stderrTail: '' } },
      ];
      await click('connections-action-uninstall-btn');
      await click('host-uninstall-confirm-btn');
      expect(byTestId('host-uninstall-confirm')).toBeNull();
      expect(textOf('connections-host-operation-title')).toBe('Uninstalling the host program failed');
      expect(textOf('connections-host-operation-message')).toContain('To remove it by hand');
      await act(async () => hostOperations.dismiss(HOST_ID));
    });

    it('lets the user dismiss a failed uninstall, and offers no dismiss while one runs', async () => {
      const bridge = await mountWith(current);
      let finish: (result: HostUninstallResult) => void = () => {};
      bridge.uninstall = () => new Promise(resolve => (finish = resolve));
      await click('connections-action-uninstall-btn');
      await click('host-uninstall-confirm-btn');
      expect(byTestId('connections-host-operation-progress')).not.toBeNull();
      expect(byTestId('host-operation-dismiss-btn')).toBeNull();
      await act(async () =>
        finish({ status: 'failed', failure: { kind: 'installFailed', detail: 'Could not stop it', stderrTail: '' } })
      );
      expect(byTestId('connections-host-operation-title')).not.toBeNull();
      expect(byTestId('host-operation-dismiss-btn')?.getAttribute('aria-label')).toBe('Dismiss error');
      await click('host-operation-dismiss-btn');
      expect(byTestId('connections-host-operation-title')).toBeNull();
      expect(byTestId('host-operation-dismiss-btn')).toBeNull();
    });

    it('does not take over an update parked elsewhere as its own confirmation', async () => {
      const bridge = await mountWith(current);
      bridge.management.updateResults = [{ status: 'confirmationRequired', work: { kind: 'unknown' } }];
      await act(async () => hostOperations.update(HOST_ID, false));
      await click('connections-action-uninstall-btn');
      expect(byTestId('host-uninstall-confirm-work')).toBeNull();
      await click('host-uninstall-confirm-btn');
      expect(bridge.management.uninstalls).toEqual([{ hostId: HOST_ID, force: false }]);
    });
  });

  it('offers an update when the host program differs from this Desktop', async () => {
    await mountWith({ ...current, info: { ...current.info, hostVersion: '1.0.0' } });
    expect(textOf('connections-host-status')).toBe('Connected');
    expect(textOf('connections-host-detail')).toContain(DESKTOP_VERSION);
    expect(actionsShown()[0]).toBe('update');
    expect(primaryShown()).toEqual(['connections-action-update-btn']);
  });

  it('draws no filled action for a connected host with nothing to update', async () => {
    await mountWith(current);
    expect(actionsShown()).toEqual(['reconnect', 'disconnect', 'uninstall']);
    expect(primaryShown()).toEqual([]);
  });

  it('shows endpoint, host version and account for a connected host', async () => {
    await mountWith(current);
    expect(textOf('connections-host-endpoint')).toBe('sam@dev.example.com:2222');
    expect(textOf('connections-host-version')).toContain(`Host version ${DESKTOP_VERSION}`);
    expect(textOf('connections-host-version')).toContain('app.example.com');
  });

  it('lists unadded ssh aliases and adds one', async () => {
    const bridge = await mountWith(null, {
      aliases: [{ alias: 'gpu', hostId: null }],
      descriptions: { gpu: { alias: 'gpu', hostname: 'gpu.example.com', user: 'sam', port: 22 } },
    });
    expect(byTestId('connections-alias')?.dataset.alias).toBe('gpu');
    await click('connections-alias-add-btn');
    expect(bridge.management.added).toEqual(['gpu']);
  });

  it('marks the add button no-drive, so an agent driving this app cannot register an SSH host', async () => {
    await mountWith(null, { aliases: [{ alias: 'gpu', hostId: null }] });
    const marked = byTestId('connections-alias-add-btn')?.closest('[data-agent-no-drive]');
    expect(marked?.getAttribute('data-agent-no-drive')).toBe('the remote host settings');
  });

  it('lists an alias added to the SSH config while the page was open once the window regains focus', async () => {
    const bridge = await mountWith(null, {
      aliases: [{ alias: 'gpu', hostId: null }],
      descriptions: {
        gpu: { alias: 'gpu', hostname: 'gpu.example.com', user: 'sam', port: 22 },
        'qa-refresh-test': { alias: 'qa-refresh-test', hostname: '127.0.0.1', user: 'sam', port: 22 },
      },
    });
    const aliasesShown = () => allByTestId('connections-alias').map(row => row.dataset.alias);
    expect(aliasesShown()).toEqual(['gpu']);

    vi.spyOn(bridge, 'sshAliases').mockResolvedValue([
      { alias: 'gpu', hostId: null },
      { alias: 'qa-refresh-test', hostId: null },
    ]);
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await settle();

    expect(aliasesShown()).toEqual(['gpu', 'qa-refresh-test']);
    const added = allByTestId('connections-alias').find(row => row.dataset.alias === 'qa-refresh-test');
    expect(added?.querySelector('[data-testid="connections-host-endpoint"]')?.textContent).toBe('sam@127.0.0.1');
  });

  it('drops an alias removed from the SSH config once the window regains focus', async () => {
    const bridge = await mountWith(null, {
      aliases: [
        { alias: 'gpu', hostId: null },
        { alias: 'qa-refresh-test', hostId: null },
      ],
    });
    const aliasesShown = () => allByTestId('connections-alias').map(row => row.dataset.alias);
    expect(aliasesShown()).toEqual(['gpu', 'qa-refresh-test']);

    vi.spyOn(bridge, 'sshAliases').mockResolvedValue([{ alias: 'gpu', hostId: null }]);
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await settle();

    expect(aliasesShown()).toEqual(['gpu']);
  });

  it("shows an alias's edited endpoint once the window regains focus", async () => {
    const bridge = await mountWith(null, {
      aliases: [{ alias: 'gpu', hostId: null }],
      descriptions: { gpu: { alias: 'gpu', hostname: 'gpu.example.com', user: 'sam', port: 22 } },
    });
    expect(textOf('connections-host-endpoint')).toBe('sam@gpu.example.com');

    vi.spyOn(bridge, 'describeSshAliases').mockResolvedValue([
      { alias: 'gpu', hostname: 'gpu2.example.com', user: 'ops', port: 2200 },
    ]);
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await settle();

    expect(textOf('connections-host-endpoint')).toBe('ops@gpu2.example.com:2200');
  });

  it("clears a saved host's endpoint when every alias is removed and the window regains focus", async () => {
    const bridge = await mountWith(current);
    expect(textOf('connections-host-endpoint')).toBe('sam@dev.example.com:2222');

    vi.spyOn(bridge, 'sshAliases').mockResolvedValue([]);
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await settle();

    expect(byTestId('connections-host-endpoint')).toBeNull();
  });

  it('resolves every alias in one call to main', async () => {
    const bridge = chatBackedHostBridge({
      aliases: [
        { alias: 'gpu', hostId: null },
        { alias: 'build', hostId: null },
      ],
      descriptions: {
        gpu: { alias: 'gpu', hostname: 'gpu.example.com', user: 'sam', port: 22 },
        build: { alias: 'build', hostname: 'build.example.com', user: 'sam', port: 22 },
      },
    });
    const describeAll = vi.spyOn(bridge, 'describeSshAliases');
    mounted = await mountHostUi(<ConnectionsSettings />, bridge);
    await settle();
    expect(describeAll).toHaveBeenCalledTimes(1);
    expect(allByTestId('connections-host-endpoint')).toHaveLength(2);
  });

  it('asks for consent once, naming what is written and where, before installing', async () => {
    const bridge = await mountWith({ status: 'needsInstall' });
    await click('connections-action-install-btn');
    expect(bridge.management.installs).toEqual([]);
    expect(textOf('host-install-consent')).toContain('~/.b4m/host');
    await click('host-install-consent-confirm-btn');
    expect(bridge.management.installs).toEqual([HOST_ID]);
  });

  it("does not ask again on a host the user already agreed to, from main's record", async () => {
    const bridge = await mountWith(
      { status: 'needsInstall' },
      { remote: { hostId: HOST_ID, label: 'devbox', state: { status: 'needsInstall' }, installConsent: true } }
    );
    await click('connections-action-install-btn');
    expect(byTestId('host-install-consent')).toBeNull();
    expect(bridge.management.installs).toEqual([HOST_ID]);
  });

  it('asks once, then stops asking on that host after its install recorded consent', async () => {
    const bridge = await mountWith({ status: 'needsInstall' });
    await click('connections-action-install-btn');
    await click('host-install-consent-confirm-btn');
    await settle();
    expect(bridge.management.installs).toEqual([HOST_ID]);
    await act(async () => bridge.remote?.setState({ status: 'needsInstall' }));
    await click('connections-action-install-btn');
    expect(byTestId('host-install-consent')).toBeNull();
    expect(bridge.management.installs).toEqual([HOST_ID, HOST_ID]);
  });

  it('does not install when consent is declined', async () => {
    const bridge = await mountWith({ status: 'needsInstall' });
    await click('connections-action-install-btn');
    await click('host-install-consent-cancel-btn');
    expect(bridge.management.installs).toEqual([]);
    expect(byTestId('host-install-consent')).toBeNull();
  });

  it('shows install progress in place of the action buttons until it ends', async () => {
    const bridge = await mountWith({ status: 'needsInstall' });
    let release: () => void = () => undefined;
    bridge.install = () =>
      new Promise(resolve => (release = () => resolve({ status: 'installed', version: 'x', restarted: false })));
    await click('connections-action-install-btn');
    await click('host-install-consent-confirm-btn');
    await act(async () =>
      bridge.management.emitProgress({
        hostId: HOST_ID,
        attempt: 1,
        startedBy: 'user',
        kind: 'install',
        progress: { phase: 'uploading', sentBytes: 50, totalBytes: 100 },
      })
    );
    expect(textOf('connections-host-operation-progress')).toContain('Uploading');
    expect(textOf('connections-host-status')).toBe('Installing');
    expect(actionsShown()).toEqual([]);
    await act(async () => release());
    await settle();
    expect(actionsShown()).not.toEqual([]);
  });

  it('asks before an update that would stop running sessions, and forces only on yes', async () => {
    const bridge = await mountWith({ ...current, info: { ...current.info, hostVersion: '1.0.0' } });
    bridge.management.updateResults = [
      {
        status: 'confirmationRequired',
        work: { kind: 'sessions', sessions: [{ sessionId: 's1', status: 'processing', backgroundJobs: 0 }] },
      },
      { status: 'installed', version: DESKTOP_VERSION, restarted: true },
    ];
    await click('connections-action-update-btn');
    expect(bridge.management.updates).toEqual([{ hostId: HOST_ID, force: false }]);
    expect(textOf('host-update-confirm-work')).toContain('1 session is running');
    await click('host-update-confirm-btn');
    expect(bridge.management.updates[1]).toEqual({ hostId: HOST_ID, force: true });
    expect(byTestId('host-update-confirm')).toBeNull();
  });

  it("shows a different build of this release as connected and usable, with Install this Desktop's version", async () => {
    await mountWith(differentBuild);
    expect(textOf('connections-host-status')).toBe('Connected');
    expect(textOf('connections-host-detail')).toBe(
      `This machine has a different build of ${DESKTOP_VERSION} (${DIFFERENT_BUILD}). This Desktop is ${DESKTOP_VERSION}.`
    );
    expect(actionsShown()).toEqual(['installDesktopBuild', 'reconnect', 'disconnect', 'uninstall']);
    expect(textOf('connections-action-installDesktopBuild-btn')).toBe("Install this Desktop's version");
  });

  it('installs over a different build only after asking about running work, then shows the host as current', async () => {
    const bridge = await mountWith(differentBuild);
    bridge.management.updateResults = [BUSY, { status: 'installed', version: DESKTOP_VERSION, restarted: true }];
    await click('connections-action-installDesktopBuild-btn');
    expect(bridge.management.updates).toEqual([{ hostId: HOST_ID, force: false }]);
    expect(byTestId('host-update-confirm')?.textContent).toContain(
      "Install this Desktop's version on devbox while it is working?"
    );
    expect(textOf('host-update-confirm-work')).toBe('1 session is running on it. Installing stops them.');
    expect(textOf('host-update-confirm-btn')).toBe('Install and interrupt');
    await click('host-update-confirm-btn');
    expect(bridge.management.updates[1]).toEqual({ hostId: HOST_ID, force: true });
    expect(byTestId('host-update-confirm')).toBeNull();

    // Main reconnects to the build it just installed.
    await act(async () => bridge.remote?.setState(current));
    await settle();
    expect(byTestId('connections-host-detail')).toBeNull();
    expect(actionsShown()).toEqual(['reconnect', 'disconnect', 'uninstall']);
  });

  it("reads as Installing, not Updating, while it puts this Desktop's version on the machine", async () => {
    const bridge = await mountWith(differentBuild);
    let finish: (value: { status: 'installed'; version: string; restarted: boolean }) => void = () => undefined;
    bridge.management.updateResults = [];
    vi.spyOn(window.b4m.host, 'update').mockImplementationOnce(() => new Promise(resolve => (finish = resolve)));
    await click('connections-action-installDesktopBuild-btn');
    expect(textOf('connections-host-status')).toBe('Installing');
    expect(actionsShown()).toEqual([]);
    await act(async () => finish({ status: 'installed', version: DESKTOP_VERSION, restarted: true }));
  });

  it('offers no install over a host whose release is newer, whatever its channel', async () => {
    await mountWith({ ...current, info: { ...current.info, hostVersion: '3.0.0-dev.g1a2b3c4.dirty' } });
    expect(actionsShown()).toEqual(['reconnect', 'disconnect', 'uninstall']);
    expect(textOf('connections-host-detail')).toContain('newer than this Desktop');
  });

  it('keeps everything running when the update question is declined', async () => {
    const bridge = await mountWith({ ...current, info: { ...current.info, hostVersion: '1.0.0' } });
    bridge.management.updateResults = [{ status: 'confirmationRequired', work: { kind: 'unknown' } }];
    await click('connections-action-update-btn');
    await click('host-update-cancel-btn');
    expect(bridge.management.updates).toHaveLength(1);
  });

  it('removes a host only after confirmation', async () => {
    const bridge = await mountWith({ status: 'needsInstall' });
    await click('connections-action-remove-btn');
    expect(bridge.management.removes).toEqual([]);
    await click('host-remove-confirm-btn');
    expect(bridge.management.removes).toEqual([HOST_ID]);
  });

  it('connects and disconnects through the bridge', async () => {
    const bridge = await mountWith({ status: 'offline', reason: 'disconnected', lastSeenAt: null });
    await click('connections-action-connect-btn');
    expect(bridge.management.connects).toEqual([HOST_ID]);
  });

  it('says why a host that keeps retrying failed, without an ssh command that may name another route', async () => {
    const unresolved = {
      kind: 'sshFailed',
      detail: 'ssh: Could not resolve hostname devbox',
      stderrTail: 'ssh: Could not resolve hostname devbox: nodename nor servname provided\n',
    } as const;
    const bridge = await mountWith({
      status: 'reconnecting',
      attempt: 1,
      nextRetryAt: Date.now(),
      lastFailure: unresolved,
    });
    expect(byTestId('connections-host-retry-failure')).toBeNull();

    await act(async () =>
      bridge.remote?.setState({ status: 'reconnecting', attempt: 2, nextRetryAt: Date.now(), lastFailure: unresolved })
    );
    await settle();
    expect(textOf('connections-host-detail')).toBe('Attempt 2');
    expect(textOf('connections-host-retry-failure-message')).toContain('Could not resolve hostname devbox');
    expect(byTestId('connections-host-retry-failure-command')).toBeNull();
    expect(byTestId('connections-host-failure')).toBeNull();

    await act(async () => bridge.remote?.setState(current));
    await settle();
    expect(byTestId('connections-host-retry-failure')).toBeNull();
  });

  it('shows one block when a host operation already says what went wrong', async () => {
    const bridge = await mountWith(current);
    const refused = { kind: 'installBusy', detail: 'An install is still running', stderrTail: '' } as const;
    const unresolved = { kind: 'sshFailed', detail: 'ssh: Could not resolve hostname devbox', stderrTail: '' } as const;
    bridge.management.uninstallResults = [{ status: 'failed', failure: refused }];
    try {
      await act(async () => hostOperations.uninstall(HOST_ID, false));
      await act(async () =>
        bridge.remote?.setState({
          status: 'reconnecting',
          attempt: 2,
          nextRetryAt: Date.now(),
          lastFailure: unresolved,
        })
      );
      await settle();
      expect(textOf('connections-host-operation')).toContain(refused.detail);
      expect(byTestId('connections-host-retry-failure')).toBeNull();
    } finally {
      await act(async () => hostOperations.dismiss(HOST_ID));
    }
    await settle();
    expect(textOf('connections-host-retry-failure-message')).toContain('Could not resolve hostname devbox');
  });

  it('keeps a refused uninstall visible when the unchanged host reconnects', async () => {
    const bridge = await mountWith(current);
    const refused = { kind: 'installBusy', detail: 'An install is still running', stderrTail: '' } as const;
    bridge.management.uninstallResults = [{ status: 'failed', failure: refused }];
    try {
      await act(async () => bridge.remote?.setState({ status: 'reconnecting', attempt: 1, nextRetryAt: Date.now() }));
      await act(async () => hostOperations.uninstall(HOST_ID, false));
      expect(bridge.management.uninstalls).toEqual([{ hostId: HOST_ID, force: false }]);
      expect(textOf('connections-host-operation')).toContain(refused.detail);
      await act(async () => bridge.remote?.setState(current));
      await settle();
      expect(textOf('connections-host-operation')).toContain(refused.detail);
      expect(hostOperations.get(HOST_ID)).toMatchObject({ status: 'failed', kind: 'uninstall', failure: refused });
    } finally {
      await act(async () => hostOperations.dismiss(HOST_ID));
    }
  });

  it('still drops a failed update after a later successful connection', async () => {
    const bridge = await mountWith(current);
    bridge.management.updateResults = [{ status: 'failed', failure }];
    try {
      await act(async () => hostOperations.update(HOST_ID, false));
      expect(byTestId('connections-host-operation')).not.toBeNull();
      await act(async () => bridge.remote?.setState({ status: 'reconnecting', attempt: 1, nextRetryAt: Date.now() }));
      await act(async () => bridge.remote?.setState(current));
      await settle();
      expect(byTestId('connections-host-operation')).toBeNull();
      expect(hostOperations.get(HOST_ID)).toEqual({ status: 'idle' });
    } finally {
      await act(async () => hostOperations.dismiss(HOST_ID));
    }
  });

  it('drops a failed install once the host connects', async () => {
    const bridge = await mountWith({ status: 'needsInstall' });
    bridge.management.installResult = { status: 'failed', failure };
    await click('connections-action-install-btn');
    await click('host-install-consent-confirm-btn');
    await settle();
    expect(byTestId('connections-host-operation')).not.toBeNull();
    await act(async () => bridge.remote?.setState(current));
    await settle();
    expect(byTestId('connections-host-operation')).toBeNull();
  });

  it('shows what ssh wrote as text, with a copyable ssh command', async () => {
    await mountWith({
      status: 'failed',
      failure: { ...failure, stderrTail: '<img src=x onerror=alert(1)> Permission denied' },
    });
    const message = byTestId('connections-host-failure-message');
    expect(message?.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(message?.querySelector('img')).toBeNull();
    expect(textOf('connections-host-failure-command')).toBe('ssh devbox');
    expect(byTestId('connections-host-failure-copy-btn')).not.toBeNull();
  });
});

describe('a saved host whose connection stopped at an unknown host key', () => {
  const unknownKey: HostConnectionState = {
    status: 'failed',
    failure: {
      kind: 'sshFailed',
      detail: 'ssh exited with code 255',
      stderrTail:
        'No ED25519 host key is known for [dev.example.com]:2222 and you have requested strict checking.\nHost key verification failed.',
    },
  };
  const offer = {
    host: 'dev.example.com',
    port: 2222,
    keyType: 'ssh-ed25519',
    fingerprint: `SHA256:${'A'.repeat(43)}`,
  };

  it('offers the key to review instead of a reconnect that would stop at it again', async () => {
    await mountWith(unknownKey);
    expect(actionsShown()).toEqual(['reviewHostKey', 'remove']);
    expect(textOf('connections-host-failure-next-step')).toMatch(/Review its host key/);
  });

  it('shows the key main read, and trusts exactly that key only on Trust', async () => {
    const bridge = await mountWith(unknownKey);
    bridge.management.hostKeyOffer = offer;
    await click('connections-action-reviewHostKey-btn');
    await settle();
    expect(bridge.management.hostKeyReviews).toEqual([HOST_ID]);
    expect(textOf('host-key-dialog-fingerprint')).toBe(offer.fingerprint);
    expect(document.activeElement).toBe(byTestId('host-key-dialog-cancel-btn'));
    expect(bridge.management.hostKeyTrusts).toEqual([]);
    await click('host-key-dialog-trust-btn');
    await settle();
    expect(bridge.management.hostKeyTrusts).toEqual([{ hostId: HOST_ID, fingerprint: offer.fingerprint }]);
    expect(byTestId('host-key-dialog')).toBeNull();
  });

  it('trusts nothing when cancelled', async () => {
    const bridge = await mountWith(unknownKey);
    bridge.management.hostKeyOffer = offer;
    await click('connections-action-reviewHostKey-btn');
    await settle();
    await click('host-key-dialog-cancel-btn');
    await settle();
    expect(bridge.management.hostKeyTrusts).toEqual([]);
    expect(byTestId('host-key-dialog')).toBeNull();
  });

  it("keeps the dialog open with main's reason when the machine then presents another key", async () => {
    const bridge = await mountWith(unknownKey);
    bridge.management.hostKeyOffer = offer;
    bridge.management.hostKeyTrustError =
      'The machine presented a different host key from the one shown, so nothing was trusted.';
    await click('connections-action-reviewHostKey-btn');
    await settle();
    await click('host-key-dialog-trust-btn');
    await settle();
    expect(textOf('host-key-dialog-error')).toMatch(/different host key/);
    expect(byTestId('host-key-dialog')).not.toBeNull();
  });

  it('says what is left to do outside the app when the key could not be read', async () => {
    await mountWith(unknownKey);
    await click('connections-action-reviewHostKey-btn');
    await settle();
    expect(textOf('host-key-dialog-error')).toMatch(/could not read the host key/);
    expect(textOf('host-key-dialog-outside-step')).toMatch(/Connect once with ssh in a terminal/);
    expect(byTestId('host-key-dialog-trust-btn')).toBeNull();
  });
});

describe('summaries', () => {
  it('counts hosts and names what needs the user', () => {
    const entry = (state: HostConnectionState) => ({ hostId: 'a', label: 'a', kind: 'remote' as const, state });
    expect(connectionsSummary([])).toMatch(/No remote hosts/);
    expect(connectionsSummary([entry(current)])).toBe('1 host, 1 connected');
    expect(connectionsAttention([entry({ status: 'needsSignIn' })])).toBe('Sign in');
    expect(connectionsAttention([entry({ status: 'failed', failure })])).toBe('Failed');
    expect(connectionsAttention([entry(current)])).toBeUndefined();
  });
});
