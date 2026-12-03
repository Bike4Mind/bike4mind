import { describe, expect, it, vi } from 'vitest';
import type { HostInstallProgressEvent, HostInstallResult, HostUninstallResult } from '@shared/hostConnection';
import { createHostOperations } from './hostOperations';

function setup(
  result: HostInstallResult | HostUninstallResult | Error,
  startedByApp: (hostId: string) => boolean = () => false
) {
  let emit: (event: HostInstallProgressEvent) => void = () => undefined;
  let snapshot: (unfinished: HostInstallProgressEvent[]) => void = () => undefined;
  const stop = vi.fn();
  const settle = vi.fn(async () => {
    if (result instanceof Error) throw result;
    return result as HostInstallResult;
  });
  const settleUninstall = vi.fn(async () => {
    if (result instanceof Error) throw result;
    return result as HostUninstallResult;
  });
  const operations = createHostOperations(
    () => ({
      install: settle,
      update: settle,
      uninstall: settleUninstall,
      onInstallProgress: (listener, onSnapshot) => {
        emit = listener;
        snapshot = onSnapshot;
        return stop;
      },
    }),
    startedByApp
  );
  return {
    operations,
    emit: (event: HostInstallProgressEvent) => emit(event),
    snapshot: (unfinished: HostInstallProgressEvent[]) => snapshot(unfinished),
    stop,
    settle,
    settleUninstall,
  };
}

describe('host operations', () => {
  it('runs an uninstall with its own kind and goes idle once the host is removed', async () => {
    const { operations, emit, settleUninstall } = setup({ status: 'uninstalled' });
    const unsubscribe = operations.subscribe(() => undefined);
    const done = operations.uninstall('h', false);
    expect(operations.get('h')).toMatchObject({ status: 'running', kind: 'uninstall', progress: null });
    emit({ hostId: 'h', attempt: 1, startedBy: 'user', kind: 'uninstall', progress: { phase: 'stopping' } });
    expect(operations.get('h')).toMatchObject({ status: 'running', progress: { phase: 'stopping' } });
    await done;
    expect(settleUninstall).toHaveBeenCalledWith('h', { force: false });
    expect(operations.get('h')).toEqual({ status: 'idle' });
    unsubscribe();
  });

  it('parks an uninstall that would stop running work, and keeps a failed one as uninstall', async () => {
    const work = { kind: 'unknown' } as const;
    const held = setup({ status: 'confirmationRequired', work });
    await held.operations.uninstall('h', false);
    expect(held.operations.get('h')).toEqual({ status: 'needsConfirmation', kind: 'uninstall', work });

    const failure = { kind: 'installFailed', detail: 'could not stop', stderrTail: '' } as const;
    const failed = setup({ status: 'failed', failure });
    await failed.operations.uninstall('h', true);
    expect(failed.operations.get('h')).toEqual({ status: 'failed', kind: 'uninstall', startedBy: 'user', failure });
  });

  it('runs an install, tracks its progress, and goes idle when it lands', async () => {
    const { operations, emit } = setup({ status: 'installed', version: '2', restarted: false });
    const unsubscribe = operations.subscribe(() => undefined);
    const done = operations.install('h');
    expect(operations.get('h')).toMatchObject({ status: 'running', kind: 'install', progress: null });
    emit({ hostId: 'h', attempt: 1, startedBy: 'user', kind: 'install', progress: { phase: 'verifying' } });
    expect(operations.get('h')).toMatchObject({ progress: { phase: 'verifying' } });
    await done;
    expect(operations.get('h').status).toBe('idle');
    unsubscribe();
  });

  it('parks an update that would interrupt work until the user agrees', async () => {
    const { operations, settle } = setup({ status: 'confirmationRequired', work: { kind: 'unknown' } });
    await operations.update('h', false);
    expect(operations.get('h')).toEqual({ status: 'needsConfirmation', kind: 'update', work: { kind: 'unknown' } });
    expect(settle).toHaveBeenCalledWith('h', { force: false });
    operations.dismiss('h');
    expect(operations.get('h').status).toBe('idle');
  });

  it('keeps the failure for display, whether returned or thrown', async () => {
    const failed = setup({
      status: 'failed',
      failure: { kind: 'installFailed', detail: 'no space', stderrTail: 'disk full' },
    });
    await failed.operations.install('h');
    expect(failed.operations.get('h')).toMatchObject({ status: 'failed', failure: { stderrTail: 'disk full' } });
    const thrown = setup(new Error('bridge down'));
    await thrown.operations.install('h');
    expect(thrown.operations.get('h')).toMatchObject({ status: 'failed', failure: { detail: 'bridge down' } });
  });

  it('ignores a second install while one runs', async () => {
    const { operations, settle } = setup({ status: 'upToDate', version: '2' });
    const first = operations.install('h');
    await operations.install('h');
    await first;
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('listens for progress only while something is subscribed', () => {
    const { operations, stop } = setup({ status: 'upToDate', version: '2' });
    const unsubscribe = operations.subscribe(() => undefined);
    unsubscribe();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  describe('installs main starts on its own', () => {
    const LOCAL = 'local';
    const local = (hostId: string) => hostId === LOCAL;
    let attempts = 0;
    const event = (
      startedBy: 'user' | 'app',
      progress: HostInstallProgressEvent['progress'],
      options: { hostId?: string; attempt?: number } = {}
    ): HostInstallProgressEvent => ({
      hostId: options.hostId ?? LOCAL,
      attempt: options.attempt ?? ++attempts,
      startedBy,
      kind: 'install',
      progress,
    });
    const broken = { kind: 'hashMismatch', detail: 'b4m-host.tar.gz does not match', stderrTail: '' } as const;

    it('still ignores one on a host whose installs only the user starts', () => {
      const { operations, emit } = setup({ status: 'upToDate', version: '2' }, local);
      operations.subscribe(() => undefined);
      emit(event('app', { phase: 'preparing' }, { hostId: 'devbox' }));
      emit(event('app', { phase: 'failed', failure: broken }, { hostId: 'devbox' }));
      expect(operations.get('devbox').status).toBe('idle');
    });

    it('shows one on this computer as it runs, its failure, and nothing once it lands', () => {
      const { operations, emit } = setup({ status: 'upToDate', version: '2' }, local);
      operations.subscribe(() => undefined);
      const first = ++attempts;
      emit(event('app', { phase: 'verifying' }, { attempt: first }));
      expect(operations.get(LOCAL)).toEqual({
        status: 'running',
        kind: 'install',
        startedBy: 'app',
        progress: { phase: 'verifying' },
      });
      emit(event('app', { phase: 'failed', failure: broken }, { attempt: first }));
      expect(operations.get(LOCAL)).toEqual({ status: 'failed', kind: 'install', startedBy: 'app', failure: broken });
      emit(event('app', { phase: 'done', version: '2' }));
      expect(operations.get(LOCAL).status).toBe('idle');
    });

    it('goes idle when an update main started is held for running work', () => {
      const { operations, emit } = setup({ status: 'upToDate', version: '2' }, local);
      operations.subscribe(() => undefined);
      const attempt = ++attempts;
      emit(event('app', { phase: 'preparing' }, { attempt }));
      expect(operations.get(LOCAL).status).toBe('running');
      emit(event('app', { phase: 'confirmationRequired' }, { attempt }));
      expect(operations.get(LOCAL).status).toBe('idle');
    });

    it('never replaces what the user started, running or failed', async () => {
      const { operations, emit } = setup({ status: 'upToDate', version: '2' }, local);
      operations.subscribe(() => undefined);
      const running = operations.install(LOCAL);
      emit(event('user', { phase: 'verifying' }));
      emit(event('app', { phase: 'failed', failure: broken }));
      expect(operations.get(LOCAL)).toMatchObject({
        status: 'running',
        startedBy: 'user',
        progress: { phase: 'verifying' },
      });
      await running;
      expect(operations.get(LOCAL).status).toBe('idle');

      const failed = setup({ status: 'failed', failure: broken }, local);
      failed.operations.subscribe(() => undefined);
      await failed.operations.install(LOCAL);
      failed.emit(event('app', { phase: 'preparing' }));
      expect(failed.operations.get(LOCAL)).toMatchObject({ status: 'failed', startedBy: 'user' });
    });

    it('drops a late step of an earlier attempt, after a newer attempt main started', () => {
      const { operations, emit } = setup({ status: 'upToDate', version: '2' }, local);
      operations.subscribe(() => undefined);
      const earlier = ++attempts;
      const newer = ++attempts;
      emit(event('app', { phase: 'failed', failure: broken }, { attempt: newer }));
      emit(event('app', { phase: 'verifying' }, { attempt: earlier }));
      expect(operations.get(LOCAL)).toMatchObject({ status: 'failed', failure: broken });
    });

    it('drops a late step of an earlier attempt, after a newer attempt the user started', async () => {
      const { operations, emit } = setup({ status: 'installed', version: '2', restarted: false }, local);
      operations.subscribe(() => undefined);
      const earlier = ++attempts;
      const newer = ++attempts;
      const install = operations.install(LOCAL);
      emit(event('user', { phase: 'preparing' }, { attempt: newer }));
      await install;
      expect(operations.get(LOCAL).status).toBe('idle');
      emit(event('app', { phase: 'failed', failure: broken }, { attempt: earlier }));
      expect(operations.get(LOCAL).status).toBe('idle');
    });

    describe('a window that stops listening and listens again', () => {
      // Main's snapshot holds each unfinished step (registerSshHosts installProgressReplay).
      const listenMidInstall = () => {
        const subject = setup({ status: 'upToDate', version: '2' }, local);
        const attempt = ++attempts;
        const unsubscribe = subject.operations.subscribe(() => undefined);
        subject.snapshot([event('app', { phase: 'uploading', sentBytes: 1, totalBytes: 2 }, { attempt })]);
        subject.emit(event('app', { phase: 'verifying' }, { attempt }));
        expect(subject.operations.get(LOCAL)).toMatchObject({ status: 'running', startedBy: 'app' });
        unsubscribe();
        return { ...subject, attempt };
      };

      it('shows nothing once an install that finished meanwhile (or was held for work) is no longer in the snapshot', () => {
        const { operations, snapshot } = listenMidInstall();
        operations.subscribe(() => undefined);
        snapshot([]);
        expect(operations.get(LOCAL).status).toBe('idle');
      });

      it('shows the failure of an install that failed meanwhile', () => {
        const { operations, snapshot, attempt } = listenMidInstall();
        operations.subscribe(() => undefined);
        snapshot([event('app', { phase: 'failed', failure: broken }, { attempt })]);
        expect(operations.get(LOCAL)).toEqual({ status: 'failed', kind: 'install', startedBy: 'app', failure: broken });
      });

      it('keeps what the user started, and leaves other hosts alone', async () => {
        const { operations, snapshot } = setup({ status: 'failed', failure: broken }, local);
        operations.subscribe(() => undefined);
        await operations.install(LOCAL);
        snapshot([event('app', { phase: 'preparing' }), event('app', { phase: 'preparing' }, { hostId: 'devbox' })]);
        expect(operations.get(LOCAL)).toMatchObject({ status: 'failed', startedBy: 'user' });
        expect(operations.get('devbox').status).toBe('idle');
      });

      it('takes live steps after the snapshot, and drops a late step of an attempt before it', () => {
        const { operations, snapshot, emit, attempt } = listenMidInstall();
        operations.subscribe(() => undefined);
        const newer = ++attempts;
        snapshot([event('app', { phase: 'preparing' }, { attempt: newer })]);
        emit(event('app', { phase: 'verifying' }, { attempt }));
        expect(operations.get(LOCAL)).toMatchObject({ status: 'running', progress: { phase: 'preparing' } });
        emit(event('app', { phase: 'done', version: '2' }, { attempt: newer }));
        expect(operations.get(LOCAL).status).toBe('idle');
      });
    });
  });
});
