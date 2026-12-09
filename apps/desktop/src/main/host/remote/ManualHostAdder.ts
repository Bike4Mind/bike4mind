import type { HostInstallFailure, ManualHostAddState, SshAliasDescription } from '@shared/hostConnection';
import {
  parseSshTargetInput,
  sameSshRoute,
  sshRouteDestination,
  sshRouteLabel,
  SSH_TARGET_ERROR_MESSAGES,
  type ManualSshTarget,
  type SshHostRoute,
} from '@shared/sshTarget';
import { classifySshFailure } from '@shared/sshFailure';
import { HOST_KEY_MISMATCH_DETAIL, HostKeyUnavailableError, presentedAnotherKey } from './hostKeys/hostKeyInspector';
import { capturedLine, type CapturedHostKey, type HostKeyCapture } from './hostKeys/hostKeyCapture';
import { HostInstallError } from './install/HostInstaller';
import type { RemoteHostProbe } from './install/hostProbe';
import type { PrepareHost } from './SshHostDirectory';

/**
 * Thrown for input main refuses before anything runs; the message is the one to show. Its name
 * stays `Error` so the renderer's ipcErrorDetail strips Electron's wrapper down to the message.
 */
export class ManualHostInputError extends Error {}

export type ManualHostAdderOptions = {
  directory: {
    add(alias: string, prepare?: PrepareHost): Promise<{ id: string }>;
    addManual(target: ManualSshTarget, prepare?: PrepareHost): Promise<{ id: string }>;
    hostWithRoute(route: SshHostRoute): string | null;
    list(): { id: string; routes: SshHostRoute[] }[];
  };
  /** The concrete aliases of `~/.ssh/config`. */
  configAliases(): Promise<string[]>;
  /** What `ssh -G` resolves a destination to (cached); null when it cannot. */
  describe(destination: string): Promise<SshAliasDescription | null>;
  /** The installer's read-only probe of the machine over ssh, in batch mode; HostInstaller.probe. */
  probe(destination: string, options: { signal: AbortSignal }): Promise<RemoteHostProbe>;
  /** Why the probed machine cannot run the host program, or null; installBlocker. */
  blocker(probe: RemoteHostProbe, label: string): HostInstallFailure | null;
  /** Reads the host key the machine presents, without trusting it (HostKeyInspector today). */
  hostKeyCapture: HostKeyCapture;
  /** The probe, with ssh also accepting `key` alone besides the known keys; nothing is recorded. */
  probeWithKey(destination: string, key: CapturedHostKey, signal: AbortSignal): Promise<RemoteHostProbe>;
  /** Records `key` in Desktop's own known_hosts for the saved host `hostId`. */
  recordHostKey(hostId: string, key: CapturedHostKey): Promise<void>;
  onChange(state: ManualHostAddState): void;
  log(message: string): void;
};

/** A typed target that turned out to be something already known, or the route to test and save. */
type Resolution = { kind: 'knownHost'; hostId: string; route: SshHostRoute } | { kind: 'new'; route: SshHostRoute };

const sameEndpoint = (a: SshAliasDescription, b: SshAliasDescription): boolean =>
  a.hostname.toLowerCase() === b.hostname.toLowerCase() &&
  a.user === b.user &&
  a.port === b.port &&
  (a.proxy ?? null) === (b.proxy ?? null);

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isUnknownHostKey = (error: unknown): boolean =>
  error instanceof HostInstallError &&
  error.failure.kind === 'sshFailed' &&
  classifySshFailure(error.failure.stderrTail) === 'hostKeyUnknown';

/**
 * Adds a machine the user typed in Settings > Connections. Main is the authority for the add in
 * flight, so a window that closes and reopens mid-test sees the real outcome (the same rule as
 * install progress, see installProgressReplay).
 *
 * One add runs at a time: the input is parsed again here (the renderer's parse is only for fast
 * feedback), matched against what is already known so one machine never gets two rows, tested
 * once with the installer's read-only probe (batch mode, bounded, cancellable, nothing left on the
 * machine), and only then saved through SshHostDirectory, the same record and connector an alias
 * host gets.
 *
 * Identity: a bare name equal to a `~/.ssh/config` alias is that alias; a target already saved as
 * a route is that host; otherwise two destinations are the same when `ssh -G` resolves them to the
 * same host name, user and port. Anything left is merged after connecting, by the host's own id
 * (SshHostDirectory.identify).
 */
export class ManualHostAdder {
  private state: ManualHostAddState = { revision: 0, status: 'idle' };
  private controller: AbortController | null = null;
  /** Set once the host is being saved: from then on the add finishes and reports, cancel or not. */
  private saving = false;
  /** The key shown while the add waits in `hostKeyConfirmation`, with what recording it needs. */
  private offered: CapturedHostKey | null = null;

  constructor(private readonly options: ManualHostAdderOptions) {}

  snapshot(): ManualHostAddState {
    return this.state;
  }

  /**
   * Starts adding `input` and resolves once the test has started; the outcome arrives through
   * onChange. Rejects with ManualHostInputError for input that does not parse or while another
   * add is testing.
   */
  async add(input: unknown): Promise<void> {
    if (typeof input !== 'string') throw new ManualHostInputError(SSH_TARGET_ERROR_MESSAGES.empty);
    if (this.state.status === 'testing') {
      throw new ManualHostInputError('Another machine is being added. Wait for it to finish, or cancel it.');
    }
    const parsed = parseSshTargetInput(input);
    if (!parsed.ok) throw new ManualHostInputError(SSH_TARGET_ERROR_MESSAGES[parsed.error]);
    const route: SshHostRoute = { source: 'manual', target: parsed.target };
    this.offered = null;
    this.set({ status: 'testing', input, route });
    this.start(signal => this.run(input, parsed.target, signal));
  }

  /**
   * The user trusts the key the add waits on. `fingerprint` must be the one shown: a key that
   * changed since cannot be trusted by a click on the old one. The machine is then probed with
   * that key alone accepted besides the known ones, so a machine presenting any other key fails
   * as a changed key, and only once it passes is the host saved and the key recorded.
   */
  confirmHostKey(fingerprint: unknown): void {
    const state = this.state;
    const key = this.offered;
    if (state.status !== 'hostKeyConfirmation' || key === null || fingerprint !== key.fingerprint) {
      throw new ManualHostInputError('That host key is no longer the one waiting to be trusted.');
    }
    this.offered = null;
    this.set({ status: 'testing', input: state.input, route: state.route });
    this.start(signal => this.testAndSave(state.input, state.route, signal, key));
  }

  /** Stops the add that is testing or waiting on a host key; a no-op otherwise. Nothing is trusted. */
  cancel(): void {
    if (this.saving) return;
    if (this.state.status !== 'testing' && this.state.status !== 'hostKeyConfirmation') return;
    this.controller?.abort();
    this.controller = null;
    this.offered = null;
    this.set({ status: 'idle' });
  }

  private start(work: (signal: AbortSignal) => Promise<void>): void {
    const controller = new AbortController();
    this.controller = controller;
    void work(controller.signal).finally(() => {
      if (this.controller === controller) this.controller = null;
    });
  }

  private async run(input: string, target: ManualSshTarget, signal: AbortSignal): Promise<void> {
    let route: SshHostRoute = { source: 'manual', target };
    try {
      const resolution = await this.resolve(target, signal);
      signal.throwIfAborted();
      if (resolution.kind === 'knownHost') {
        // Through the directory, so a host the user had turned off connects again, as an alias add does.
        await this.save(resolution.route);
        this.finish(signal, {
          status: 'added',
          input,
          hostId: resolution.hostId,
          route: resolution.route,
          existing: true,
        });
        return;
      }
      if (!sameSshRoute(resolution.route, route)) {
        route = resolution.route;
        this.set({ status: 'testing', input, route });
      }
    } catch (error) {
      this.fail(input, route, signal, error);
      return;
    }
    await this.testAndSave(input, route, signal, null);
  }

  /**
   * Probes the machine, then saves it. `key`, once the user trusted it, is the one key accepted
   * besides the known ones and is recorded for the saved host. Without it, an unknown host key
   * pauses the add in `hostKeyConfirmation` with the key the machine presents.
   */
  private async testAndSave(
    input: string,
    route: SshHostRoute,
    signal: AbortSignal,
    key: CapturedHostKey | null
  ): Promise<void> {
    const destination = sshRouteDestination(route);
    try {
      const probe = key
        ? await this.options.probeWithKey(destination, key, signal)
        : await this.options.probe(destination, { signal });
      signal.throwIfAborted();
      const blocker = this.options.blocker(probe, sshRouteLabel(route));
      if (blocker) {
        this.finish(signal, { status: 'failed', input, route, failure: blocker });
        return;
      }
      // The key is recorded before the host is saved, so its first connection already trusts it.
      const hostId = await this.save(route, key ? id => this.options.recordHostKey(id, key) : undefined);
      this.finish(signal, { status: 'added', input, hostId, route, existing: false });
    } catch (error) {
      if (key === null && isUnknownHostKey(error)) {
        await this.offerHostKey(input, route, signal);
        return;
      }
      if (key !== null && presentedAnotherKey(error) && error instanceof HostInstallError) {
        const failure = {
          kind: 'hostKeyMismatch',
          detail: HOST_KEY_MISMATCH_DETAIL,
          stderrTail: error.failure.stderrTail,
        } as const;
        this.options.log(`HOST: adding ${sshRouteLabel(route)} failed: ${failure.detail}`);
        this.finish(signal, { status: 'failed', input, route, failure });
        return;
      }
      this.fail(input, route, signal, error);
    }
  }

  private async offerHostKey(input: string, route: SshHostRoute, signal: AbortSignal): Promise<void> {
    try {
      const key = await this.options.hostKeyCapture.capture(sshRouteDestination(route), signal);
      capturedLine(key);
      if (signal.aborted) return;
      this.offered = key;
      const { host, port, keyType, fingerprint } = key;
      this.set({ status: 'hostKeyConfirmation', input, route, hostKey: { host, port, keyType, fingerprint } });
    } catch (error) {
      this.fail(input, route, signal, error);
    }
  }

  private fail(input: string, route: SshHostRoute, signal: AbortSignal, error: unknown): void {
    if (signal.aborted) return;
    const failure: HostInstallFailure =
      error instanceof HostInstallError
        ? error.failure
        : error instanceof HostKeyUnavailableError
          ? {
              kind: error.reason === 'sshTooOld' ? 'sshTooOldForHostKeys' : 'hostKeyUnavailable',
              detail: error.message,
              stderrTail: error.stderr,
            }
          : { kind: 'sshFailed', detail: errorMessage(error), stderrTail: '' };
    this.options.log(`HOST: adding ${sshRouteLabel(route)} failed: ${failure.detail}`);
    this.finish(signal, { status: 'failed', input, route, failure });
  }

  private async resolve(target: ManualSshTarget, signal: AbortSignal): Promise<Resolution> {
    const manual: SshHostRoute = { source: 'manual', target };
    const aliases = await this.options.configAliases();
    if (target.user === null && target.port === null) {
      const alias = aliases.find(candidate => candidate.toLowerCase() === target.host);
      if (alias !== undefined) return this.known({ source: 'sshConfigAlias', alias });
    }
    const saved = this.options.directory.hostWithRoute(manual);
    if (saved !== null) return { kind: 'knownHost', hostId: saved, route: manual };

    const endpoint = await this.options.describe(sshRouteDestination(manual));
    if (endpoint === null) return { kind: 'new', route: manual };
    const savedRoutes = this.options.directory.list().flatMap(record => record.routes);
    const configRoutes = aliases.map((alias): SshHostRoute => ({ source: 'sshConfigAlias', alias }));
    for (const candidate of [...savedRoutes, ...configRoutes]) {
      signal.throwIfAborted();
      const described = await this.options.describe(sshRouteDestination(candidate));
      if (described && sameEndpoint(described, endpoint)) return this.known(candidate);
    }
    return { kind: 'new', route: manual };
  }

  /** A route that already exists: the host it belongs to, or an alias that is not added yet. */
  private known(route: SshHostRoute): Resolution {
    const hostId = this.options.directory.hostWithRoute(route);
    return hostId === null ? { kind: 'new', route } : { kind: 'knownHost', hostId, route };
  }

  private async save(route: SshHostRoute, prepare?: PrepareHost): Promise<string> {
    this.saving = true;
    try {
      const record =
        route.source === 'sshConfigAlias'
          ? await this.options.directory.add(route.alias, prepare)
          : await this.options.directory.addManual(route.target, prepare);
      return record.id;
    } finally {
      this.saving = false;
    }
  }

  /** Records the outcome unless the add was cancelled meanwhile (cancel already went back to idle). */
  private finish(signal: AbortSignal, outcome: StateChange & { status: 'failed' | 'added' }): void {
    if (signal.aborted) return;
    this.set(outcome);
  }

  private set(next: StateChange): void {
    this.state = { ...next, revision: this.state.revision + 1 };
    this.options.onChange(this.state);
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A state without its revision, which set() assigns. */
type StateChange = DistributiveOmit<ManualHostAddState, 'revision'>;
