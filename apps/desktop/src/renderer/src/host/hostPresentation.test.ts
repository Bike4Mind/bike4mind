import { describe, expect, it } from 'vitest';
import type { HostConnectionState, HostEntry } from '@shared/hostConnection';
import { fakeHostInfo } from '../__fixtures__/chatBackedHostBridge';
import {
  accountLine,
  failureMessage,
  failureNextStep,
  failureTitle,
  formatLastSeen,
  hostActions,
  type HostAction,
  hostBadgeText,
  hostBuildNote,
  hostBuildRelation,
  hostStatusView,
  primaryHostAction,
  retryFailure,
  sendBlockAction,
  sendBlockedReason,
  updateAvailable,
} from './hostPresentation';

const NOW = 1_000_000_000;
const remote = (state: HostConnectionState): HostEntry => ({
  hostId: 'devbox',
  label: 'devbox',
  kind: 'remote',
  state,
});
const connected = (hostVersion = '2.0.0'): HostConnectionState => ({
  status: 'connected',
  info: { ...fakeHostInfo('devbox'), hostVersion },
  latencyMs: 40,
});
const CANARY = '2.0.0-canary.20261202093015.1a2b3c4d5e6f';
const DEV = '2.0.0-dev.g1a2b3c4.dirty';
const failure = {
  kind: 'sshFailed',
  detail: 'Connection failed',
  stderrTail: 'Permission denied (publickey).\n',
} as const;

describe('hostActions', () => {
  it.each<[string, HostConnectionState, string[]]>([
    ['connecting', { status: 'connecting' }, ['disconnect']],
    [
      'reconnecting',
      { status: 'reconnecting', attempt: 2, nextRetryAt: NOW },
      ['reconnect', 'disconnect', 'uninstall'],
    ],
    ['connected and current', connected(), ['reconnect', 'disconnect', 'uninstall']],
    ['connected with an older host program', connected('1.0.0'), ['update', 'reconnect', 'disconnect', 'uninstall']],
    ['turned off', { status: 'offline', reason: 'disconnected', lastSeenAt: null }, ['connect', 'uninstall', 'remove']],
    [
      'unreachable',
      { status: 'offline', reason: 'unreachable', lastSeenAt: null },
      ['reconnect', 'uninstall', 'remove'],
    ],
    [
      'signed out of Bike4Mind',
      { status: 'offline', reason: 'signedOut', lastSeenAt: null },
      ['signInApp', 'uninstall', 'remove'],
    ],
    ['connected with a newer host program', connected('3.0.0'), ['reconnect', 'disconnect', 'uninstall']],
    [
      'connected with a different build of this release',
      connected(DEV),
      ['installDesktopBuild', 'reconnect', 'disconnect', 'uninstall'],
    ],
    ['not installed', { status: 'needsInstall' }, ['install', 'remove']],
    ['update required', { status: 'needsUpdate', required: true }, ['update', 'uninstall', 'remove']],
    ['needs sign-in', { status: 'needsSignIn' }, ['signIn', 'disconnect', 'uninstall', 'remove']],
    [
      'signed in to another account',
      { status: 'accountMismatch' } as HostConnectionState,
      ['disconnect', 'uninstall', 'remove'],
    ],
    ['failed', { status: 'failed', failure }, ['reconnect', 'uninstall', 'remove']],
    [
      'stopped at an unknown host key',
      {
        status: 'failed',
        failure: {
          kind: 'sshFailed',
          detail: 'Connection failed',
          stderrTail:
            'No ED25519 host key is known for devbox and you have requested strict checking.\nHost key verification failed.\n',
        },
      },
      ['reviewHostKey', 'remove'],
    ],
    [
      'retrying past an unknown host key',
      {
        status: 'reconnecting',
        attempt: 2,
        nextRetryAt: NOW,
        lastFailure: {
          kind: 'sshFailed',
          detail: 'Host key verification failed.',
          stderrTail: 'No ED25519 host key is known for devbox and you have requested strict checking.\n',
        },
      },
      ['reviewHostKey', 'reconnect', 'disconnect', 'uninstall'],
    ],
  ])('%s', (_name, state, expected) => {
    expect(hostActions(remote(state), '2.0.0')).toEqual(expected);
  });

  it('offers no install over a host whose core is higher, whatever its channel', () => {
    expect(hostActions(remote(connected('3.0.0-dev.g1a2b3c4.dirty')), CANARY)).toEqual([
      'reconnect',
      'disconnect',
      'uninstall',
    ]);
  });

  it('offers nothing for the local host', () => {
    expect(hostActions({ ...remote(connected()), kind: 'local' }, '2.0.0')).toEqual([]);
  });

  it.each<[string, HostConnectionState, HostAction[]]>([
    ['connected to an older daemon', connected('1.0.0'), ['update']],
    ['connected to a newer daemon', connected('3.0.0'), []],
    ['connected to a different build of this release', connected(DEV), ['installDesktopBuild']],
    ['not installed', { status: 'needsInstall' }, ['install']],
    ['update required', { status: 'needsUpdate', required: true }, ['update']],
    ['reconnecting', { status: 'reconnecting', attempt: 2, nextRetryAt: NOW }, []],
    ['failed', { status: 'failed', failure }, []],
  ])('offers the local daemon only its install or update when %s', (_name, state, expected) => {
    expect(hostActions({ ...remote(state), kind: 'local' }, '2.0.0')).toEqual(expected);
  });
});

describe('updateAvailable', () => {
  it('compares the host program with this Desktop, and never guesses before the version is known', () => {
    expect(updateAvailable(connected('1.0.0'), '2.0.0')).toBe(true);
    expect(updateAvailable(connected('2.0.0'), '2.0.0')).toBe(false);
    expect(updateAvailable(connected('1.0.0'), '')).toBe(false);
  });

  it('compares versions as versions, so 10 is newer than 9 and a newer host is no update', () => {
    expect(updateAvailable(connected('1.9.0'), '1.10.0')).toBe(true);
    expect(updateAvailable(connected('1.10.0'), '1.9.0')).toBe(false);
    expect(updateAvailable(connected('3.0.0'), '2.0.0')).toBe(false);
    expect(updateAvailable(connected('not-a-version'), '2.0.0')).toBe(false);
  });
});

describe('hostBuildRelation', () => {
  it('relates the connected build as relateHostBuild does, and nothing that is not connected', () => {
    expect(hostBuildRelation(connected('1.0.0'), '2.0.0')).toEqual({ kind: 'hostOlder' });
    expect(hostBuildRelation(connected('2.0.0'), '2.0.0')).toEqual({ kind: 'same' });
    expect(hostBuildRelation(connected('3.0.0'), '2.0.0')).toEqual({ kind: 'hostNewer' });
    expect(hostBuildRelation(connected(DEV), CANARY)).toEqual({ kind: 'differentBuild', core: '2.0.0' });
    expect(hostBuildRelation(connected('3.0.0'), '')).toEqual({ kind: 'unknown' });
    expect(hostBuildRelation({ status: 'needsInstall' }, '2.0.0')).toEqual({ kind: 'unknown' });
  });
});

describe('hostBuildNote', () => {
  it('tells a newer host to wait for a Desktop update', () => {
    expect(hostBuildNote(connected('3.0.0'), '2.0.0')).toBe(
      'The host program (3.0.0) is newer than this Desktop (2.0.0). Update Desktop to match; the host is left as it is.'
    );
  });

  it('says a source run is a different build of a canary, not a newer one', () => {
    expect(hostBuildNote(connected(DEV), CANARY)).toBe(
      `This machine has a different build of 2.0.0 (${DEV}). This Desktop is ${CANARY}.`
    );
    expect(hostBuildNote(connected(CANARY), DEV)).toBe(
      `This machine has a different build of 2.0.0 (${CANARY}). This Desktop is ${DEV}.`
    );
  });

  it('names the version Update installs on an older host, and nothing while that version is unknown', () => {
    expect(hostBuildNote(connected('1.0.0'), '2.0.0')).toBe("Update installs 2.0.0, this Desktop's version.");
    expect(hostBuildNote(connected('1.0.0'), '')).toBeNull();
  });

  it('says nothing for the same or an unreadable build', () => {
    expect(hostBuildNote(connected('2.0.0'), '2.0.0')).toBeNull();
    expect(hostBuildNote(connected('not-a-version'), '2.0.0')).toBeNull();
  });
});

describe('primaryHostAction', () => {
  const local = (state: HostConnectionState): HostEntry => ({ ...remote(state), kind: 'local' });
  it.each<[string, HostEntry, string, HostAction | null]>([
    ['a current connected host', remote(connected('2.0.0')), '2.0.0', null],
    ['an older connected host', remote(connected('1.0.0')), '2.0.0', 'update'],
    ['a different build', remote(connected(DEV)), CANARY, null],
    [
      'an unreachable host',
      remote({ status: 'offline', reason: 'unreachable', lastSeenAt: null }),
      '2.0.0',
      'reconnect',
    ],
    ['a connecting host', remote({ status: 'connecting' }), '2.0.0', null],
    ['a host without the program', remote({ status: 'needsInstall' }), '2.0.0', 'install'],
    ['an older local daemon', local(connected('1.0.0')), '2.0.0', 'update'],
  ])('highlights the right action for %s', (_name, entry, desktopVersion, expected) => {
    expect(primaryHostAction(entry.state, hostActions(entry, desktopVersion))).toBe(expected);
  });
});

describe('sendBlockAction', () => {
  it('offers Reconnect for a dropped host, Sign in when this computer is signed out, and nothing while waiting', () => {
    expect(sendBlockAction({ status: 'offline', reason: 'unreachable', lastSeenAt: null })).toBe('reconnect');
    expect(sendBlockAction({ status: 'offline', reason: 'signedOut', lastSeenAt: null })).toBe('signInApp');
    expect(sendBlockAction({ status: 'failed', failure })).toBe('reconnect');
    expect(sendBlockAction({ status: 'connecting' })).toBeNull();
  });
});

describe('hostStatusView', () => {
  it('says offline with when it was last seen', () => {
    const view = hostStatusView(
      { status: 'offline', reason: 'noNetwork', lastSeenAt: NOW - 2 * 3_600_000 },
      '2.0.0',
      NOW
    );
    expect(view.label).toBe('Offline 2h ago');
    expect(view.tone).toBe('neutral');
  });

  it('shows a different build of this release as connected, with the note', () => {
    expect(hostStatusView(connected(DEV), CANARY, NOW)).toEqual({
      label: 'Connected',
      tone: 'success',
      detail: `This machine has a different build of 2.0.0 (${DEV}). This Desktop is ${CANARY}.`,
    });
  });

  it('keeps an older connected host Connected, naming the version Update installs', () => {
    expect(hostStatusView(connected('1.0.0'), '2.0.0', NOW)).toEqual({
      label: 'Connected',
      tone: 'success',
      detail: "Update installs 2.0.0, this Desktop's version.",
    });
  });

  it('names the target version for a host that needs an update, and no target while it is unknown', () => {
    expect(hostStatusView({ status: 'needsUpdate', required: true }, '2.0.0', NOW)).toEqual({
      label: 'Update required',
      tone: 'warning',
      detail: "Update installs 2.0.0, this Desktop's version.",
    });
    expect(hostStatusView({ status: 'needsUpdate', required: false }, '', NOW).detail).toBeUndefined();
  });

  it('names the failure kind for a failed host', () => {
    expect(hostStatusView({ status: 'failed', failure }, '2.0.0', NOW)).toMatchObject({
      label: 'Failed',
      tone: 'danger',
      detail: 'SSH sign-in was refused',
    });
  });
});

describe('hostBadgeText', () => {
  it('is empty for a connected current host and short for every other state', () => {
    expect(hostBadgeText(connected(), '2.0.0', NOW)).toBeNull();
    expect(hostBadgeText(connected('1.0.0'), '2.0.0', NOW)).toBe('update');
    // A different build works as it is: the sidebar stays quiet, Connections and the panel explain it.
    expect(hostBadgeText(connected(DEV), CANARY, NOW)).toBeNull();
    expect(hostBadgeText({ status: 'needsSignIn' }, '2.0.0', NOW)).toBe('sign in');
    expect(hostBadgeText({ status: 'offline', reason: 'unreachable', lastSeenAt: NOW - 120_000 }, '2.0.0', NOW)).toBe(
      'offline 2 min ago'
    );
  });
});

describe('formatLastSeen', () => {
  it.each([
    [null, 'a while ago'],
    [NOW - 5_000, 'just now'],
    [NOW - 5 * 60_000, '5 min ago'],
    [NOW - 3 * 3_600_000, '3h ago'],
    [NOW - 2 * 86_400_000, '2d ago'],
  ])('%s', (lastSeenAt, expected) => {
    expect(formatLastSeen(lastSeenAt, NOW)).toBe(expected);
  });
});

describe('failure text', () => {
  it('shows what ssh wrote, falling back to the detail when it wrote nothing', () => {
    expect(failureMessage(failure)).toBe('Permission denied (publickey).');
    expect(failureMessage({ ...failure, stderrTail: '  ' })).toBe('Connection failed');
  });

  it('titles installer failures too', () => {
    expect(failureTitle({ kind: 'installFailed', detail: '', stderrTail: '' })).toMatch(/Installing/);
    expect(failureTitle({ kind: 'nodeTooOld', detail: '', stderrTail: '' })).toMatch(/too old/);
    expect(failureTitle({ kind: 'runtimeMissing', detail: '', stderrTail: '' }, 'local')).toMatch(/no Node runtime/);
    expect(failureTitle({ kind: 'hashMismatch', detail: '', stderrTail: '' }, 'local')).toMatch(/host program did not/);
    expect(failureTitle({ kind: 'diskFull', detail: '', stderrTail: '' }, 'local')).toMatch(/disk is full/);
  });

  it("titles the remote runtime's failures, each with the step that helps", () => {
    const download = (reason: 'offline' | 'http' | 'tooLarge' | 'localDiskFull') =>
      ({ kind: 'runtimeDownloadFailed', reason, detail: '', stderrTail: '' }) as const;
    expect(failureTitle(download('offline'))).toBe('Could not download the Node runtime');
    expect(failureNextStep(download('offline'))).toMatch(/internet connection, then try again/);
    expect(failureTitle(download('http'))).toBe('nodejs.org did not serve the Node runtime');
    expect(failureNextStep(download('http'))).toMatch(/Try again in a few minutes/);
    expect(failureTitle(download('tooLarge'))).toBe('The Node runtime download was larger than expected');
    expect(failureNextStep(download('tooLarge'))).toMatch(/proxy or firewall/);
    expect(failureTitle(download('localDiskFull'))).toBe('Not enough disk space on this computer for the Node runtime');
    expect(failureNextStep(download('localDiskFull'))).toBe('Free up space on this computer, then try again.');

    const kind = (value: 'runtimeMissing' | 'nodeMissing' | 'hashMismatch' | 'diskFull' | 'unsupportedLibc') =>
      ({ kind: value, detail: '', stderrTail: '' }) as const;
    expect(failureTitle(kind('runtimeMissing'))).toBe('The Node runtime does not run on this machine');
    expect(failureNextStep(kind('runtimeMissing'))).toMatch(/noexec/);
    // A remote launcher's nodeMissing means the pinned runtime, never Node.js for the user to install.
    expect(failureTitle(kind('nodeMissing'))).toBe('The Node runtime does not run on this machine');
    expect(failureNextStep(kind('nodeMissing'))).toMatch(/noexec/);
    expect(failureTitle(kind('hashMismatch'))).toBe('The Node runtime did not match its checksum');
    expect(failureNextStep(kind('hashMismatch'))).toMatch(/^Nothing was installed\. Try again/);
    expect(failureTitle(kind('diskFull'))).toBe('Not enough disk space on this machine');
    expect(failureNextStep(kind('diskFull'))).toMatch(/Free up space/);
    expect(failureTitle(kind('unsupportedLibc'))).toBe("This machine's Linux is not supported");
    expect(failureNextStep(kind('unsupportedLibc'))).toMatch(/glibc-based Linux/);

    // This computer's host keeps its own words for the kinds it shares.
    expect(failureNextStep(kind('diskFull'), 'local')).toBeNull();
    expect(failureNextStep(kind('hashMismatch'), 'local')).toBeNull();
  });

  it('names an old ssh on this computer, with an update or a terminal as the next step', () => {
    const tooOld = { kind: 'sshTooOldForHostKeys' as const, detail: 'too old', stderrTail: '' };
    expect(failureTitle(tooOld)).toBe("This computer's ssh is too old for Desktop to check host keys");
    expect(failureNextStep(tooOld)).toMatch(/^Update OpenSSH on this computer to 7\.6 or newer.*ssh in a terminal/);
  });

  it('says the shipped runtime is missing for the local host, and the pinned runtime for SSH hosts', () => {
    const nodeMissing = { kind: 'nodeMissing', detail: 'spawn failed', stderrTail: '' } as const;
    expect(failureTitle(nodeMissing)).toBe('The Node runtime does not run on this machine');
    expect(failureTitle(nodeMissing, 'remote')).toBe('The Node runtime does not run on this machine');
    expect(failureMessage(nodeMissing)).toBe('spawn failed');

    expect(failureTitle(nodeMissing, 'local')).toMatch(/ships with this app is missing/);
    expect(failureTitle(nodeMissing, 'local')).not.toMatch(/Node\.js is not installed/);
    const localMessage = failureMessage(nodeMissing, 'local');
    expect(localMessage).toMatch(/Reinstalling or updating Bike4Mind fixes it/);
    expect(localMessage).not.toMatch(/install Node/i);
    expect(localMessage).toMatch(/spawn failed$/);

    const failed: HostConnectionState = { status: 'failed', failure: nodeMissing };
    expect(hostStatusView(failed, '2.0.0', NOW).detail).toBe('The Node runtime does not run on this machine');
    expect(hostStatusView(failed, '2.0.0', NOW, 'local').detail).toMatch(/ships with this app is missing/);
  });

  it('keeps every other local failure on the shared text', () => {
    expect(failureTitle(failure, 'local')).toBe(failureTitle(failure));
    expect(failureMessage(failure, 'local')).toBe(failureMessage(failure));
  });

  it('names a recognised ssh failure and its one next step, and keeps the generic title otherwise', () => {
    const ssh = (stderrTail: string) => ({ kind: 'sshFailed' as const, detail: 'x', stderrTail });
    const unknownKey = ssh('No ED25519 host key is known for devbox and you have requested strict checking.');
    expect(failureTitle(unknownKey)).toBe("This machine's host key is not trusted yet");
    expect(failureNextStep(unknownKey)).toMatch(/Review its host key/);
    const changed = ssh('WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.');
    expect(failureTitle(changed)).toBe("This machine's host key has changed");
    expect(failureNextStep(changed)).toMatch(/will not connect/);
    expect(failureTitle(ssh('kex_exchange_identification: read: Connection reset'))).toBe('SSH could not connect');
    expect(failureNextStep(ssh('kex_exchange_identification: read: Connection reset'))).toMatch(/own message/);
    expect(failureMessage(ssh('debug1: x\nkex_exchange_identification: read: Connection reset\u001b[0m'))).toBe(
      'kex_exchange_identification: read: Connection reset'
    );
    expect(failureNextStep({ kind: 'nodeTooOld', detail: '', stderrTail: '' })).toBeNull();
  });
});

describe('retryFailure', () => {
  const unresolved = {
    kind: 'sshFailed',
    detail: 'ssh: Could not resolve hostname devbox',
    stderrTail: 'ssh: Could not resolve hostname devbox: nodename nor servname provided',
  } as const;
  const timedOut = { kind: 'lost', detail: 'connect timed out after 60000 ms', stderrTail: '' } as const;

  it.each<[string, HostConnectionState, boolean]>([
    ['a later retry', { status: 'reconnecting', attempt: 2, nextRetryAt: NOW, lastFailure: unresolved }, true],
    [
      'an unreachable host',
      { status: 'offline', reason: 'unreachable', lastSeenAt: null, lastFailure: unresolved },
      true,
    ],
    ['the first retry', { status: 'reconnecting', attempt: 1, nextRetryAt: NOW, lastFailure: unresolved }, false],
    ['a connect that timed out', { status: 'reconnecting', attempt: 3, nextRetryAt: NOW, lastFailure: timedOut }, true],
    ['a retry with no failure recorded', { status: 'reconnecting', attempt: 3, nextRetryAt: NOW }, false],
    ['a disconnected host', { status: 'offline', reason: 'disconnected', lastSeenAt: null }, false],
    ['a failed host, which shows its own block', { status: 'failed', failure: unresolved }, false],
  ])('for %s: %s', (_name, state, shown) => {
    const recorded = state.status === 'reconnecting' || state.status === 'offline' ? state.lastFailure : undefined;
    expect(retryFailure(state)).toEqual(shown ? recorded : null);
  });
});

describe('sendBlockedReason', () => {
  it('blocks any state but connected, keeping the draft', () => {
    expect(sendBlockedReason('devbox', connected(), NOW)).toBeNull();
    expect(sendBlockedReason('devbox', undefined, NOW)).toBeNull();
    expect(sendBlockedReason('devbox', { status: 'offline', reason: 'unreachable', lastSeenAt: null }, NOW)).toMatch(
      /devbox is not connected \(offline a while ago\)/
    );
  });
});

describe('accountLine', () => {
  it('names the server the host is signed in on, never the raw account id', () => {
    expect(accountLine({ userId: 'u', environmentUrl: 'https://app.example.com/x' })).toBe(
      'Signed in on app.example.com'
    );
    expect(accountLine({ userId: 'u', environmentUrl: 'not a url' })).toBe('Signed in');
    expect(accountLine(null)).toBe('Not signed in');
  });

  it('names who the host is signed in as when it reports it, as a 1.4 host does', () => {
    const account = { userId: 'u', environmentUrl: 'https://app.example.com' };
    expect(accountLine({ ...account, displayName: 'Ada', email: 'ada@example.com' })).toBe(
      'Signed in as Ada (ada@example.com) on app.example.com'
    );
    expect(accountLine({ ...account, email: 'ada@example.com' })).toBe(
      'Signed in as ada@example.com on app.example.com'
    );
    expect(accountLine({ ...account, environmentUrl: 'not a url', displayName: 'Ada' })).toBe('Signed in as Ada');
  });
});
