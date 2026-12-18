import { describe, expect, it, vi } from 'vitest';
import type { HostEntry, HostInstallProgressEvent } from '@shared/hostConnection';
import { IPC_CHANNELS } from '@shared/ipc';

const sent: unknown[][] = [];
vi.mock('electron', () => ({ ipcMain: { handle: () => undefined } }));
vi.mock('../../windows', () => ({
  appWindows: () => [{ webContents: { isDestroyed: () => false, send: (...args: unknown[]) => sent.push(args) } }],
}));

const { broadcastInstallProgress, forgetFailuresOnConnect, installProgressReplay } = await import('./registerSshHosts');

const step = (
  hostId: string,
  attempt: number,
  progress: HostInstallProgressEvent['progress']
): HostInstallProgressEvent => ({ hostId, attempt, startedBy: 'app', kind: 'install', progress });

describe('install progress replay', () => {
  it('keeps each host latest unfinished step for a window that listens late, and forgets it once done', () => {
    const failed = step('local', 1, {
      phase: 'failed',
      failure: { kind: 'hashMismatch', detail: 'does not match its manifest', stderrTail: '' },
    });
    broadcastInstallProgress(step('local', 1, { phase: 'preparing' }));
    broadcastInstallProgress(failed);
    broadcastInstallProgress(step('devbox', 2, { phase: 'verifying' }));
    expect(installProgressReplay()).toEqual([failed, step('devbox', 2, { phase: 'verifying' })]);
    expect(sent).toHaveLength(3);
    expect(sent[1]).toEqual([IPC_CHANNELS.hostInstallProgress, failed]);

    broadcastInstallProgress(step('local', 3, { phase: 'done', version: '1.0.0' }));
    broadcastInstallProgress(step('devbox', 2, { phase: 'done', version: '1.0.0' }));
    expect(installProgressReplay()).toEqual([]);
  });

  it('forgets an update held for running work', () => {
    broadcastInstallProgress(step('local', 4, { phase: 'preparing' }));
    broadcastInstallProgress(step('local', 4, { phase: 'confirmationRequired' }));
    expect(installProgressReplay()).toEqual([]);
  });

  it('forgets a finished uninstall', () => {
    broadcastInstallProgress({ ...step('devbox', 6, { phase: 'stopping' }), kind: 'uninstall' });
    broadcastInstallProgress({ ...step('devbox', 6, { phase: 'removed' }), kind: 'uninstall' });
    expect(installProgressReplay()).toEqual([]);
  });

  describe('a failure', () => {
    const failed = (hostId: string, attempt: number) =>
      step(hostId, attempt, { phase: 'failed', failure: { kind: 'hashMismatch', detail: 'x', stderrTail: '' } });
    const entry = (hostId: string, status: 'connected' | 'connecting' | 'reconnecting') =>
      ({ hostId, state: { status } }) as unknown as HostEntry;

    it('keeps a refused uninstall in the replay when its unchanged host reconnects', () => {
      const hostId = 'refused-uninstall';
      const refused: HostInstallProgressEvent = {
        ...failed(hostId, 7),
        startedBy: 'user',
        kind: 'uninstall',
        progress: {
          phase: 'failed',
          failure: { kind: 'installBusy', detail: 'An install is still running', stderrTail: '' },
        },
      };
      forgetFailuresOnConnect([entry(hostId, 'connecting')]);
      broadcastInstallProgress(refused);
      try {
        forgetFailuresOnConnect([entry(hostId, 'connected')]);
        expect(installProgressReplay()).toEqual([refused]);
      } finally {
        broadcastInstallProgress({ ...refused, progress: { phase: 'removed' } });
      }
    });

    it.each(['install', 'update'] as const)('still forgets a failed %s after a later connection', kind => {
      const hostId = `recovered-${kind}`;
      const event: HostInstallProgressEvent = { ...failed(hostId, 8), kind };
      forgetFailuresOnConnect([entry(hostId, 'connecting')]);
      broadcastInstallProgress(event);
      try {
        forgetFailuresOnConnect([entry(hostId, 'connected')]);
        expect(installProgressReplay()).toEqual([]);
      } finally {
        broadcastInstallProgress({ ...event, progress: { phase: 'done', version: '1.0.0' } });
      }
    });

    it('is forgotten when its host moves into connected, not for a host already connected', () => {
      forgetFailuresOnConnect([
        entry('local', 'connecting'),
        entry('devbox', 'connecting'),
        entry('other', 'connected'),
      ]);
      broadcastInstallProgress(failed('local', 5));
      broadcastInstallProgress(failed('devbox', 5));
      broadcastInstallProgress(failed('other', 5));
      forgetFailuresOnConnect([
        entry('local', 'connected'),
        entry('devbox', 'connecting'),
        entry('other', 'connected'),
      ]);
      expect(installProgressReplay()).toEqual([failed('devbox', 5), failed('other', 5)]);
      broadcastInstallProgress(step('devbox', 5, { phase: 'done', version: '1.0.0' }));
      broadcastInstallProgress(step('other', 5, { phase: 'done', version: '1.0.0' }));
    });

    it('of an update that left its host connected survives other hosts changing, and goes when it reconnects', () => {
      forgetFailuresOnConnect([entry('local', 'connected'), entry('devbox', 'connecting')]);
      broadcastInstallProgress(failed('local', 6));
      forgetFailuresOnConnect([entry('local', 'connected'), entry('devbox', 'connected')]);
      forgetFailuresOnConnect([entry('local', 'connected'), entry('devbox', 'reconnecting')]);
      expect(installProgressReplay()).toEqual([failed('local', 6)]);

      forgetFailuresOnConnect([entry('local', 'reconnecting'), entry('devbox', 'reconnecting')]);
      expect(installProgressReplay()).toEqual([failed('local', 6)]);
      forgetFailuresOnConnect([entry('local', 'connected'), entry('devbox', 'reconnecting')]);
      expect(installProgressReplay()).toEqual([]);
    });
  });
});
