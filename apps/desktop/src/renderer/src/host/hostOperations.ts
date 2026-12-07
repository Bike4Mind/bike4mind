import { useEffect, useRef, useSyncExternalStore } from 'react';
import type {
  HostEntry,
  HostInstallApi,
  HostInstallFailure,
  HostInstallProgress,
  HostInstallProgressEvent,
  HostInstallResult,
  HostRunningWork,
  HostUninstallResult,
} from '@shared/hostConnection';
import { hostRegistry, useHostEntries } from './hostRegistry';

type StartedBy = HostInstallProgressEvent['startedBy'];
type OperationKind = HostInstallProgressEvent['kind'];

/** How a running operation of each kind is named: the status while it runs, and the noun. */
export const OPERATION_LABEL: Record<OperationKind, { running: string; noun: string }> = {
  install: { running: 'Installing', noun: 'Install' },
  update: { running: 'Updating', noun: 'Update' },
  uninstall: { running: 'Uninstalling', noun: 'Uninstall' },
};

/**
 * Where one host's install or update stands in this window. The host's connection state stays
 * main's (see hostRegistry); this holds only what the registry cannot: progress between the
 * steps of an install, a refused update waiting for the user's yes, and the last failure.
 * `startedBy` is `app` for one main ran on its own (installsStartedByApp).
 */
export type HostOperation =
  | { status: 'idle' }
  | { status: 'running'; kind: OperationKind; startedBy: StartedBy; progress: HostInstallProgress | null }
  | { status: 'needsConfirmation'; kind: OperationKind; work: HostRunningWork }
  | { status: 'failed'; kind: OperationKind; startedBy: StartedBy; failure: HostInstallFailure };

/**
 * Whether main installs and updates this host on its own, before connecting, rather than only
 * when the user asks: this computer's host when it runs in its own daemon. Those installs are
 * shown here as they run and when they fail; another host's are main's business until the user
 * asks.
 */
export function installsStartedByApp(entry: HostEntry): boolean {
  return entry.kind === 'local';
}

const IDLE: HostOperation = { status: 'idle' };

export type HostOperations = {
  get(hostId: string): HostOperation;
  subscribe(listener: () => void): () => void;
  /** Records consent in main and installs; progress arrives meanwhile. */
  install(hostId: string): Promise<void>;
  /**
   * Without `force` an update never stops a daemon with work running: it parks in needsConfirmation.
   * `kind` is how the progress reads: `install` when it replaces a different build of this release.
   */
  update(hostId: string, force: boolean, kind?: 'install' | 'update'): Promise<void>;
  /** Like `update`: without `force` a daemon with work running parks it in needsConfirmation. */
  uninstall(hostId: string, force: boolean): Promise<void>;
  /** Drops a failure or a pending confirmation. */
  dismiss(hostId: string): void;
};

type Source = () => Pick<HostInstallApi, 'install' | 'update' | 'uninstall' | 'onInstallProgress'>;

const registeredHostInstallsStartedByApp = (hostId: string): boolean =>
  hostRegistry.entries().some(entry => entry.hostId === hostId && installsStartedByApp(entry));

/** One the user started, or waiting on the user: nothing main does on its own replaces it. */
const userOwns = (operation: HostOperation | undefined): boolean =>
  operation !== undefined &&
  (operation.status === 'needsConfirmation' || (operation.status !== 'idle' && operation.startedBy === 'user'));

function appOperation({ kind, progress }: HostInstallProgressEvent): HostOperation {
  // An update held for running work changed nothing; the row offers Update, which asks first.
  if (progress.phase === 'done' || progress.phase === 'confirmationRequired') return IDLE;
  if (progress.phase === 'failed') return { status: 'failed', kind, startedBy: 'app', failure: progress.failure };
  return { status: 'running', kind, startedBy: 'app', progress };
}

const failureOf = (error: unknown): HostInstallFailure => ({
  kind: 'installFailed',
  detail: error instanceof Error ? error.message : String(error),
  stderrTail: '',
});

export function createHostOperations(
  source: Source,
  hostInstallsStartedByApp: (hostId: string) => boolean = registeredHostInstallsStartedByApp
): HostOperations {
  const byHost = new Map<string, HostOperation>();
  const latestAttempt = new Map<string, number>();
  const listeners = new Set<() => void>();
  let stop: (() => void) | null = null;

  const set = (hostId: string, next: HostOperation) => {
    if (next.status === 'idle') byHost.delete(hostId);
    else byHost.set(hostId, next);
    for (const listener of listeners) listener();
  };

  const onProgress = (event: HostInstallProgressEvent) => {
    const { hostId, attempt } = event;
    // A late step of an earlier attempt never replaces what a newer one showed.
    if (attempt < (latestAttempt.get(hostId) ?? 0)) return;
    latestAttempt.set(hostId, attempt);
    const current = byHost.get(hostId);
    if (event.startedBy === 'user') {
      if (current?.status === 'running' && current.startedBy === 'user') {
        set(hostId, { ...current, progress: event.progress });
      }
      return;
    }
    if (hostInstallsStartedByApp(hostId) && !userOwns(current)) set(hostId, appOperation(event));
  };

  /**
   * Main's word on where each host's app-started operation stands, sent when this window starts
   * listening: it replaces what this window kept, so a step it missed while nothing listened
   * (the `done` of an install that finished meanwhile) cannot leave a stale entry behind.
   */
  const onSnapshot = (unfinished: HostInstallProgressEvent[]) => {
    const startedByApp = new Map(
      unfinished.filter(event => event.startedBy === 'app').map(step => [step.hostId, step])
    );
    for (const hostId of new Set([...byHost.keys(), ...startedByApp.keys()])) {
      if (!hostInstallsStartedByApp(hostId) || userOwns(byHost.get(hostId))) continue;
      const event = startedByApp.get(hostId);
      if (event) latestAttempt.set(hostId, Math.max(event.attempt, latestAttempt.get(hostId) ?? 0));
      set(hostId, event ? appOperation(event) : IDLE);
    }
  };

  const run = async (
    hostId: string,
    kind: OperationKind,
    start: () => Promise<HostInstallResult | HostUninstallResult>
  ) => {
    if (byHost.get(hostId)?.status === 'running') return;
    set(hostId, { status: 'running', kind, startedBy: 'user', progress: null });
    try {
      const result = await start();
      if (result.status === 'confirmationRequired')
        set(hostId, { status: 'needsConfirmation', kind, work: result.work });
      else if (result.status === 'failed')
        set(hostId, { status: 'failed', kind, startedBy: 'user', failure: result.failure });
      else set(hostId, IDLE);
    } catch (error) {
      set(hostId, { status: 'failed', kind, startedBy: 'user', failure: failureOf(error) });
    }
  };

  return {
    get: hostId => byHost.get(hostId) ?? IDLE,
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) stop = source().onInstallProgress(onProgress, onSnapshot);
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stop?.();
        stop = null;
      };
    },
    install: hostId => run(hostId, 'install', () => source().install(hostId)),
    update: (hostId, force, kind = 'update') => run(hostId, kind, () => source().update(hostId, { force })),
    uninstall: (hostId, force) => run(hostId, 'uninstall', () => source().uninstall(hostId, { force })),
    dismiss(hostId) {
      if (byHost.get(hostId)?.status !== 'running') set(hostId, IDLE);
    },
  };
}

export const hostOperations: HostOperations = createHostOperations(() => window.b4m.host);

/**
 * The host's operation, with a failure dropped once the host connects: the user has fixed the
 * machine, so the red block is stale. Only the move into `connected` clears it, because a failed
 * update leaves the host connected on the build it had and must stay on screen. A failed uninstall
 * is exempt: a refused one leaves the machine untouched and reconnects the host itself, so the
 * error stays until the user dismisses it from the host notice.
 */
export function useHostOperation(hostId: string, operations: HostOperations = hostOperations): HostOperation {
  const operation = useSyncExternalStore(
    operations.subscribe,
    () => operations.get(hostId),
    () => operations.get(hostId)
  );
  const status = useHostEntries().find(entry => entry.hostId === hostId)?.state.status;
  const previous = useRef(status);
  useEffect(() => {
    const justConnected = status === 'connected' && previous.current !== 'connected';
    previous.current = status;
    if (justConnected && operation.status === 'failed' && operation.kind !== 'uninstall') operations.dismiss(hostId);
  }, [status, operation.status, hostId, operations]);
  return operation;
}
