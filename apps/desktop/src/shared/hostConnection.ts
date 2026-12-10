import type { ChatSessionStatus } from './chat';
import type { HostConnectFailure, HostResult } from './hostProtocol';
import type { SshHostRoute } from './sshTarget';

/** What `host/initialize` and `host/info` report about a host. */
export type HostInfo = HostResult<'host/info'>;
export type HostAccount = HostInfo['account'];

/**
 * Why a host is offline. `disconnected`: the user turned it off. `signedOut`: Desktop has no
 * account to connect remote hosts with. Neither retries on its own. `noNetwork`: retried once the
 * network is back. `unreachable`: connecting kept failing; retried at the slowest backoff.
 */
export type HostOfflineReason = 'disconnected' | 'signedOut' | 'noNetwork' | 'unreachable';

/**
 * Where Desktop's link to one host stands. Only `connected` serves session requests; a request to
 * a host in any other state fails at once with capabilityUnavailable. `needsSignIn` and
 * `accountMismatch` have a live control connection, so the `host/*` methods (sign-in among them)
 * still reach the host.
 *
 * `needsUpdate.required` is false when the installed host differs from this Desktop's and nothing
 * runs on it, so updating interrupts nothing; true when the two speak different protocol majors,
 * or when the installed host cannot run at all.
 * A connected host of another version that still speaks this major stays `connected`; compare
 * `info.hostVersion` to show that an update is available.
 *
 * `lastFailure` on `reconnecting` and `offline` (`unreachable` only) is why the latest attempt
 * failed, so the user sees the cause while Desktop keeps retrying. It lives only in the state, so
 * any transition away from retrying drops it.
 */
export type HostConnectionState =
  | { status: 'connecting' }
  | { status: 'connected'; info: HostInfo; latencyMs: number }
  | { status: 'reconnecting'; attempt: number; nextRetryAt: number; lastFailure?: HostConnectFailure }
  | { status: 'offline'; reason: HostOfflineReason; lastSeenAt: number | null; lastFailure?: HostConnectFailure }
  | { status: 'needsInstall' }
  | { status: 'needsUpdate'; required: boolean }
  | { status: 'needsSignIn' }
  | { status: 'accountMismatch'; hostAccount: NonNullable<HostAccount> }
  | { status: 'failed'; failure: HostConnectFailure };

export type HostConnectionStatus = HostConnectionState['status'];

/** `local` is the machine Desktop runs on; it is never removed and never needs an account check. */
export type HostKind = 'local' | 'remote';

export type HostEntry = {
  hostId: string;
  label: string;
  kind: HostKind;
  state: HostConnectionState;
  /** Whether the user agreed to installs and updates of the host program on this host; remote hosts only. */
  installConsent?: boolean;
};

/** An alias from the user's `~/.ssh/config`; `hostId` is the host it is a route to, once added. */
export type SshAliasEntry = { alias: string; hostId: string | null };

/** What `ssh -G` resolves an alias to, without connecting. */
export type SshAliasDescription = {
  alias: string;
  hostname: string;
  user: string;
  port: number;
  /** The ProxyJump or ProxyCommand ssh goes through, if any; behind another hop, one address is another machine. */
  proxy?: string;
};

/**
 * A machine's host key, read without trusting it, for the user to confirm: `host` and `port` are
 * where ssh connects (after `~/.ssh/config`), `fingerprint` is OpenSSH's `SHA256:...` form.
 */
export type HostKeyOffer = { host: string; port: number; keyType: string; fingerprint: string };

/** A saved remote host and the route it is named by (its first). */
export type SshHostRouteEntry = { hostId: string; route: SshHostRoute };

/**
 * Where adding a typed host stands. Main owns it, so closing Settings mid-test loses nothing: a
 * window that subscribes gets the current state first. `testing` runs one non-interactive ssh
 * check of the machine; `hostKeyConfirmation` waits for the user to trust the machine's host
 * key, which nothing does on its own; `failed` and `added` stay until the user starts another
 * add, so the outcome is there when Settings opens again. `revision` grows with every change, so
 * a listener keeps the newest whichever arrives first.
 */
export type ManualHostAddState = { revision: number } & (
  | { status: 'idle' }
  | { status: 'testing'; input: string; route: SshHostRoute }
  | { status: 'hostKeyConfirmation'; input: string; route: SshHostRoute; hostKey: HostKeyOffer }
  | { status: 'failed'; input: string; route: SshHostRoute; failure: HostInstallFailure }
  | { status: 'added'; input: string; hostId: string; route: SshHostRoute; existing: boolean }
);

/**
 * Managing the hosts themselves, beside the protocol bridge. `onStateChanged` sends the whole
 * list on every change, a removal included. connect, disconnect and remove reject for a host
 * that is not registered; remove also rejects for the local host.
 */
export type HostConnectionsApi = {
  list(): Promise<HostEntry[]>;
  onStateChanged(listener: (hosts: HostEntry[]) => void): () => void;
  /** Connects now, skipping any backoff wait; a no-op for a connected host. */
  connect(hostId: string): Promise<void>;
  /** Closes every connection to the host and keeps it offline until connect. */
  disconnect(hostId: string): Promise<void>;
  remove(hostId: string): Promise<void>;
  /** The concrete Host aliases of `~/.ssh/config` (no patterns), in file order. */
  sshAliases(): Promise<SshAliasEntry[]>;
  /** What `ssh -G` resolves each alias of `sshAliases` to, resolved together and cached in main; an alias ssh cannot resolve is left out. */
  describeSshAliases(): Promise<SshAliasDescription[]>;
  /**
   * Adds the machine an alias of `sshAliases` reaches and starts connecting; resolves with its
   * hostId. An alias that is already a route resolves with its host's id. A machine without the
   * host program installed shows as `needsInstall`.
   */
  addSshHost(alias: string): Promise<string>;
  /** Each saved remote host's first route: what it is called, and the ssh command that reaches it. */
  sshHostRoutes(): Promise<SshHostRouteEntry[]>;
  /**
   * Starts adding the machine the user typed (`host`, `user@host`, `user@host:port`, `ssh://...`):
   * main parses it, matches it against known hosts and aliases, tests the connection, and only
   * then saves it. Progress and the outcome arrive through onManualSshHostAdd. Rejects for input
   * that does not parse, and while another add is testing.
   */
  addManualSshHost(input: string): Promise<void>;
  /** Stops the add that is testing or waiting on a host key; the state returns to idle and nothing is trusted. */
  cancelManualSshHost(): Promise<void>;
  /**
   * The user trusts the host key the add is waiting on, named by its fingerprint (which must be
   * the one shown). Main checks that the machine presents exactly that key, records it in
   * Desktop's own known_hosts, and finishes the add; progress arrives through onManualSshHostAdd.
   */
  confirmManualSshHostKey(fingerprint: string): Promise<void>;
  /** Reads the host key a saved host's machine presents, without trusting it, to show for review. */
  reviewSshHostKey(hostId: string): Promise<HostKeyOffer>;
  /**
   * Trusts the key reviewSshHostKey showed for `hostId` (named by its fingerprint): main checks
   * the machine presents that key, records it in Desktop's own known_hosts, then connects. Rejects
   * when the machine presents another key; nothing is recorded then.
   */
  trustSshHostKey(hostId: string, fingerprint: string): Promise<void>;
  /** The add's state now, then every change; returns the unsubscribe. */
  onManualSshHostAdd(listener: (state: ManualHostAddState) => void): () => void;
};

/**
 * Why installing or updating the host program on a machine failed: a connection failure kind
 * (`nodeMissing`, `nodeTooOld` and `unsupportedPlatform` say what the machine lacks), or one of
 * the installer's own. `probeFailed`: the machine's answer to the probe could not be read.
 * `installBusy`: another install to the same machine held its lock for too long.
 * `installFailed`: a step on the machine failed; `stderrTail` says which. `artifactUnavailable`:
 * this Desktop has no usable copy of the host program to install.
 *
 * This computer's install (main/host/local) adds three of its own: `runtimeMissing`, this
 * Desktop has no Node runtime for its local host (reinstalling Bike4Mind fixes it);
 * `hashMismatch`, a copied file does not match the manifest shipped with this Desktop, so nothing
 * was activated; `diskFull`, the disk ran out of space during the install. On this computer
 * `installBusy` means another Bike4Mind is installing at the same time.
 *
 * A remote machine runs the host program on a Node runtime Desktop downloads, verifies and copies
 * to it (main/host/remote/runtime). There `runtimeDownloadFailed` means this computer could not
 * download that runtime (`reason` says why); `hashMismatch`, the runtime did not match its pinned
 * SHA-256, downloaded or copied, so nothing was activated; `runtimeMissing`, the runtime arrived but
 * does not run on the machine (a home on a filesystem mounted noexec, or a C library it does not
 * support); `diskFull`, the machine has too little free space for it; `unsupportedLibc`, the
 * machine's Linux uses a C library the runtime is not built for (musl).
 *
 * `hostKeyUnavailable`: Desktop could not read the machine's host key to show it (ssh took no
 * new key off it, e.g. a jump host's key is unknown, or the key read is not the one ssh
 * reported); `detail` says which. `sshTooOldForHostKeys`: this computer's ssh refused an option
 * reading the key needs (accept-new, OpenSSH 7.6+). `hostKeyMismatch`: the
 * user trusted the key shown, then the machine presented another one, so nothing was trusted.
 */
export type HostInstallFailureKind =
  | HostConnectFailure['kind']
  | 'probeFailed'
  | 'installBusy'
  | 'installFailed'
  | 'artifactUnavailable'
  | 'runtimeMissing'
  | 'hashMismatch'
  | 'diskFull'
  | 'hostKeyUnavailable'
  | 'sshTooOldForHostKeys'
  | 'hostKeyMismatch'
  | 'runtimeDownloadFailed'
  | 'unsupportedLibc';
/**
 * Why the runtime download failed: no connection (or it stalled), an HTTP answer other than the
 * archive, a body over the size cap, or this computer's disk filling up while saving it.
 */
export type RuntimeDownloadFailureReason = 'offline' | 'http' | 'tooLarge' | 'localDiskFull';
export type HostInstallFailure =
  | { kind: Exclude<HostInstallFailureKind, 'runtimeDownloadFailed'>; detail: string; stderrTail: string }
  | { kind: 'runtimeDownloadFailed'; reason: RuntimeDownloadFailureReason; detail: string; stderrTail: string };

/**
 * One step of an install or update, in order: `preparing` (finding this Desktop's copy of the
 * host program; building it, in a source run), `probing` the machine, then, when the machine does
 * not have this Desktop's pinned Node runtime yet, `downloadingRuntime` it to this computer
 * (`totalBytes` null when the server did not say) and `uploadingRuntime` it to the machine, then
 * `uploading` the host program, `verifying` an upload, `activating` it, `restarting` (stopping the old daemon and reconnecting,
 * only when one ran), then `done`, `failed`, or `confirmationRequired` for an update that stopped
 * because work is running (nothing changed; the user decides whether to stop that work).
 * An uninstall reports `probing`, `stopping` (the daemon is stopped and the install removed), then
 * `removed`, `failed` or `confirmationRequired`.
 */
export type HostInstallProgress =
  | { phase: 'preparing' }
  | { phase: 'probing' }
  | { phase: 'downloadingRuntime'; receivedBytes: number; totalBytes: number | null }
  | { phase: 'uploadingRuntime'; sentBytes: number; totalBytes: number }
  | { phase: 'uploading'; sentBytes: number; totalBytes: number }
  | { phase: 'verifying' }
  | { phase: 'activating' }
  | { phase: 'restarting' }
  | { phase: 'done'; version: string }
  | { phase: 'failed'; failure: HostInstallFailure }
  | { phase: 'confirmationRequired' }
  | { phase: 'stopping' }
  | { phase: 'removed' };

/**
 * One step of an install or update. `attempt` numbers the installs and updates main runs, rising for
 * each host, so a late step of an earlier attempt can be told from a newer one. `startedBy` is
 * `app` for one nobody clicked: the install or update main runs on its own before connecting.
 */
export type HostInstallProgressEvent = {
  hostId: string;
  attempt: number;
  startedBy: 'user' | 'app';
  kind: 'install' | 'update' | 'uninstall';
  progress: HostInstallProgress;
};

/** A session whose work an update would interrupt: a turn running or waiting on the user, or background commands. */
export type HostBusySession = { sessionId: string; status: ChatSessionStatus; backgroundJobs: number };

/**
 * What a running daemon is doing. `unknown` when it cannot be asked: it speaks another protocol
 * major, so its sessions cannot be listed.
 */
export type HostRunningWork = { kind: 'sessions'; sessions: HostBusySession[] } | { kind: 'unknown' };

/**
 * `force`: the user agreed to interrupt the work a `confirmationRequired` answer reported. Without
 * it, an update never stops a daemon that has work running.
 */
export type HostUpdateOptions = { force: boolean };

/**
 * `installed`: this Desktop's version is now the machine's host program; `restarted` when an
 * older daemon was stopped for it. `upToDate`: it already was, and nothing changed.
 * `confirmationRequired`: a daemon with work running would have to stop; nothing changed.
 */
export type HostInstallResult =
  | { status: 'installed'; version: string; restarted: boolean }
  | { status: 'upToDate'; version: string }
  | { status: 'confirmationRequired'; work: HostRunningWork }
  | { status: 'failed'; failure: HostInstallFailure };

/**
 * `uninstalled`: the host program is gone from the machine and the host from this Desktop.
 * `confirmationRequired`: its daemon has work running; nothing changed. `failed`: the host stays,
 * disconnected unless the failure came before the daemon was touched (e.g. the probe could not
 * reach the machine). When the daemon would not stop or the removal failed, the detail names a
 * command that does it by hand.
 */
export type HostUninstallResult =
  | { status: 'uninstalled' }
  | { status: 'confirmationRequired'; work: HostRunningWork }
  | { status: 'failed'; failure: HostInstallFailure };

/**
 * Installing, updating and uninstalling the host program on a remote machine over SSH. Each
 * resolves, never rejects, for a registered remote host with an SSH alias; progress arrives through
 * `onInstallProgress` meanwhile. One operation runs per host at a time; a second call waits for
 * the first.
 */
export type HostInstallApi = {
  /**
   * Records the user's consent to install and update the host program on this machine (kept in
   * `hosts.json`; later updates that interrupt nothing then run without asking), and installs
   * this Desktop's version.
   */
  install(hostId: string): Promise<HostInstallResult>;
  /** Installs this Desktop's version over another one; see HostUpdateOptions for running work. */
  update(hostId: string, options: HostUpdateOptions): Promise<HostInstallResult>;
  /**
   * Stops the host program and removes it, its data and its sign-in from the machine, then removes
   * the host and its saved host key from this Desktop. `force` as for `update`.
   */
  uninstall(hostId: string, options: HostUpdateOptions): Promise<HostUninstallResult>;
  /**
   * Install and update steps as they happen. Also sends, once, main's snapshot of where each host's
   * operation stands now (`onSnapshot`): the latest step of each one that has not finished, a
   * failure included, and nothing for a host with none. A step sent after the snapshot comes after it.
   */
  onInstallProgress(
    listener: (event: HostInstallProgressEvent) => void,
    onSnapshot: (unfinished: HostInstallProgressEvent[]) => void
  ): () => void;
};
