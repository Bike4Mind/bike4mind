import { describe, expect, it, vi } from 'vitest';
import type { HostEntry, HostInstallProgressEvent } from '@shared/hostConnection';
import { IPC_CHANNELS } from '@shared/ipc';

const sent: unknown[][] = [];
vi.mock('electron', () => ({ ipcMain: { handle: () => undefined } }));
vi.mock('../../windows', () => ({
  appWindows: () => [{ webContents: { isDestroyed: () => false, send: (...args: unknown[]) => sent.push(args) } }],
}));

const { broadcastInstallProgress, forgetFailuresOfConnected, installProgressReplay } =
  await import('./registerSshHosts');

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

  it('forgets an update held for running work, and a failure once its host connects', () => {
    broadcastInstallProgress(step('local', 4, { phase: 'preparing' }));
    broadcastInstallProgress(step('local', 4, { phase: 'confirmationRequired' }));
    expect(installProgressReplay()).toEqual([]);

    const failed = (hostId: string) =>
      step(hostId, 5, { phase: 'failed', failure: { kind: 'hashMismatch', detail: 'x', stderrTail: '' } });
    broadcastInstallProgress(failed('local'));
    broadcastInstallProgress(failed('devbox'));
    broadcastInstallProgress(step('other', 6, { phase: 'verifying' }));
    const entry = (hostId: string, status: 'connected' | 'connecting') =>
      ({ hostId, state: { status } }) as unknown as HostEntry;
    forgetFailuresOfConnected([
      entry('local', 'connected'),
      entry('devbox', 'connecting'),
      entry('other', 'connected'),
    ]);
    expect(installProgressReplay()).toEqual([failed('devbox'), step('other', 6, { phase: 'verifying' })]);
  });
});
