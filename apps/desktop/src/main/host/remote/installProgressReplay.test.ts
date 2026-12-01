import { describe, expect, it, vi } from 'vitest';
import type { HostInstallProgressEvent } from '@shared/hostConnection';
import { IPC_CHANNELS } from '@shared/ipc';

const sent: unknown[][] = [];
vi.mock('electron', () => ({ ipcMain: { handle: () => undefined } }));
vi.mock('../../windows', () => ({
  appWindows: () => [{ webContents: { isDestroyed: () => false, send: (...args: unknown[]) => sent.push(args) } }],
}));

const { broadcastInstallProgress, installProgressReplay } = await import('./registerSshHosts');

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
});
