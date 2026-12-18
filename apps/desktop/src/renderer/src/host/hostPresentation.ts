import type {
  HostAccount,
  HostConnectionState,
  HostEntry,
  HostInstallFailure,
  HostOfflineReason,
  RuntimeDownloadFailureReason,
} from '@shared/hostConnection';
import type { HostConnectFailure } from '@shared/hostProtocol';
import { relateHostBuild, type HostBuildRelation } from '@shared/hostBuild';
import { classifySshFailure, SSH_FAILURE_TITLE, sshFailureNextStep, sshMessageForDisplay } from '@shared/sshFailure';

/** Everything a user can do to a host from Connections or its panel. */
export type HostAction =
  | 'connect'
  | 'reconnect'
  | 'disconnect'
  | 'install'
  | 'update'
  /** Replaces a different build of this release with this Desktop's, as an update does. */
  | 'installDesktopBuild'
  /** Signs the host in to the user's account (device flow). */
  | 'signIn'
  /** Signs this Desktop in to Bike4Mind, which every host connection needs. */
  | 'signInApp'
  /** Shows the host key of a machine whose connection stopped at it, to check and trust in Desktop. */
  | 'reviewHostKey'
  /** Removes the host program from the machine, then the host from Desktop. Remote hosts only. */
  | 'uninstall'
  | 'remove';

export type HostTone = 'success' | 'warning' | 'danger' | 'neutral' | 'primary';

export type HostStatusView = {
  label: string;
  tone: HostTone;
  /** One line under the label when the state has more to say. */
  detail?: string;
};

/** How the connected host program's build relates to this Desktop's (relateHostBuild); unknown when not connected. */
export function hostBuildRelation(state: HostConnectionState, desktopVersion: string): HostBuildRelation {
  if (state.status !== 'connected') return { kind: 'unknown' };
  return relateHostBuild(state.info.hostVersion, desktopVersion);
}

/** A host that is behind this Desktop. Main keeps it connected and offers nothing else. */
export function updateAvailable(state: HostConnectionState, desktopVersion: string): boolean {
  if (state.status === 'needsUpdate') return true;
  return hostBuildRelation(state, desktopVersion).kind === 'hostOlder';
}

/**
 * A connected host on another build of this release than this Desktop's: usable as it is, and
 * replaced only when the user asks (installDesktopBuild), so two Desktops sharing a machine never
 * fight over it.
 */
export function differentBuildInstalled(state: HostConnectionState, desktopVersion: string): boolean {
  return hostBuildRelation(state, desktopVersion).kind === 'differentBuild';
}

/**
 * The line under a connected host whose build is not this Desktop's. An older host names the
 * version Update installs. A newer host gets no action, since installing this Desktop's build would
 * be a downgrade; a different build of this release says so plainly beside the action that replaces it.
 */
export function hostBuildNote(state: HostConnectionState, desktopVersion: string): string | null {
  if (state.status !== 'connected') return null;
  const relation = hostBuildRelation(state, desktopVersion);
  const { hostVersion } = state.info;
  if (relation.kind === 'hostOlder') return updateTargetNote(desktopVersion);
  if (relation.kind === 'hostNewer')
    return `The host program (${hostVersion}) is newer than this Desktop (${desktopVersion}). Update Desktop to match; the host is left as it is.`;
  if (relation.kind === 'differentBuild')
    return `This machine has a different build of ${relation.core} (${hostVersion}). This Desktop is ${desktopVersion}.`;
  return null;
}

/** What Update puts on the machine; null while this Desktop's version is not known yet. */
const updateTargetNote = (desktopVersion: string): string | null =>
  desktopVersion === '' ? null : `Update installs ${desktopVersion}, this Desktop's version.`;

const OFFLINE_DETAIL: Record<HostOfflineReason, string> = {
  disconnected: 'Turned off. Connect to use it again.',
  signedOut: 'Sign in to Bike4Mind on this computer to connect hosts.',
  noNetwork: 'Waiting for the network. It reconnects by itself.',
  unreachable: 'Could not be reached. It keeps trying in the background.',
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** "just now", "5 min ago", "2h ago", "3d ago"; "a while ago" when it was never seen. */
export function formatLastSeen(lastSeenAt: number | null, now: number): string {
  if (lastSeenAt === null) return 'a while ago';
  const elapsed = Math.max(0, now - lastSeenAt);
  if (elapsed < MINUTE_MS) return 'just now';
  if (elapsed < HOUR_MS) return `${Math.floor(elapsed / MINUTE_MS)} min ago`;
  if (elapsed < DAY_MS) return `${Math.floor(elapsed / HOUR_MS)}h ago`;
  return `${Math.floor(elapsed / DAY_MS)}d ago`;
}

const FAILURE_TITLE: Record<HostConnectFailure['kind'], string> = {
  sshFailed: 'SSH could not connect',
  notInstalled: 'The host program is not installed',
  nodeMissing: 'Node.js is not installed on this machine',
  nodeTooOld: 'Node.js on this machine is too old',
  unsupportedPlatform: 'This machine is not supported',
  daemonStartTimeout: 'The host program did not start',
  daemonVersionMismatch: 'The host program is a different version',
  protocolMismatch: 'The host program speaks another protocol version',
  lost: 'The connection was lost',
};

/**
 * A local daemon reports a runtime that is missing or cannot start as `nodeMissing` (the protocol
 * has no kind of its own for it). That runtime ships with the app, so installing Node.js is the
 * wrong advice: the app itself needs reinstalling or updating.
 */
const isLocalRuntimeFailure = (failure: HostConnectFailure | HostInstallFailure, hostKind: HostEntry['kind']) =>
  hostKind === 'local' && failure.kind === 'nodeMissing';

/** An uninstall's installFailed, which failureTitle would name as an install's. */
export const UNINSTALL_FAILED_TITLE = 'Uninstalling the host program failed';

const RUNTIME_DOWNLOAD_TITLE: Record<RuntimeDownloadFailureReason, string> = {
  offline: 'Could not download the Node runtime',
  http: 'nodejs.org did not serve the Node runtime',
  tooLarge: 'The Node runtime download was larger than expected',
  localDiskFull: 'Not enough disk space on this computer for the Node runtime',
};

const RUNTIME_DOWNLOAD_NEXT_STEP: Record<RuntimeDownloadFailureReason, string> = {
  offline: "Check this computer's internet connection, then try again.",
  http: 'nodejs.org may be busy for a moment. Try again in a few minutes.',
  tooLarge: 'Try again. If it happens again, a proxy or firewall on this network may be changing the download.',
  localDiskFull: 'Free up space on this computer, then try again.',
};

/**
 * Titles for the failures of putting the Node runtime on a remote machine (main/host/remote). The
 * same kinds on this computer's host (main/host/local) mean its own runtime or files, and keep
 * their own titles.
 */
function remoteRuntimeTitle(failure: HostConnectFailure | HostInstallFailure): string | null {
  if (failure.kind === 'runtimeDownloadFailed') return RUNTIME_DOWNLOAD_TITLE[failure.reason];
  // A remote launcher exits nodeMissing when the pinned runtime is gone (remoteScripts.ts launcherScript).
  if (failure.kind === 'runtimeMissing' || failure.kind === 'nodeMissing')
    return 'The Node runtime does not run on this machine';
  if (failure.kind === 'hashMismatch') return 'The Node runtime did not match its checksum';
  if (failure.kind === 'diskFull') return 'Not enough disk space on this machine';
  if (failure.kind === 'unsupportedLibc') return "This machine's Linux is not supported";
  return null;
}

export function failureTitle(
  failure: HostConnectFailure | HostInstallFailure,
  hostKind: HostEntry['kind'] = 'remote'
): string {
  if (isLocalRuntimeFailure(failure, hostKind))
    return 'The Node runtime that ships with this app is missing or could not start';
  if (failure.kind === 'sshFailed') return SSH_FAILURE_TITLE[classifySshFailure(failure.stderrTail)];
  const runtimeTitle = hostKind === 'remote' ? remoteRuntimeTitle(failure) : null;
  if (runtimeTitle) return runtimeTitle;
  if (failure.kind in FAILURE_TITLE) return FAILURE_TITLE[failure.kind as HostConnectFailure['kind']];
  if (failure.kind === 'installBusy') return 'Another install is running on this machine';
  if (failure.kind === 'artifactUnavailable') return 'This app has no copy of the host program to install';
  if (failure.kind === 'runtimeMissing') return 'This app has no Node runtime for its local host';
  if (failure.kind === 'hashMismatch') return "The host program did not match this app's copy";
  if (failure.kind === 'diskFull') return 'The disk is full';
  if (failure.kind === 'hostKeyUnavailable') return "Desktop could not show this machine's host key";
  if (failure.kind === 'sshTooOldForHostKeys') return "This computer's ssh is too old for Desktop to check host keys";
  if (failure.kind === 'hostKeyMismatch') return 'The machine presented a different host key';
  return 'Installing the host program failed';
}

/** The real message to show: what ssh or the host wrote to stderr, else main's own detail. Plain text only. */
export function failureMessage(
  failure: HostConnectFailure | HostInstallFailure,
  hostKind: HostEntry['kind'] = 'remote'
): string {
  // ssh's own words for a mismatch read as an ordinary unknown or changed key; main's say what happened.
  const stderr = failure.kind === 'hostKeyMismatch' ? '' : sshMessageForDisplay(failure.stderrTail);
  const message = stderr === '' ? failure.detail : stderr;
  if (!isLocalRuntimeFailure(failure, hostKind)) return message;
  return `The runtime Bike4Mind ships for this computer's host is missing or could not start. Reinstalling or updating Bike4Mind fixes it.\n\n${message}`;
}

/** Outside the app: Desktop has no key to show, so the user's own ssh is the only one that can ask. */
export const HOST_KEY_OUTSIDE_STEP =
  'Connect once with ssh in a terminal, check that the fingerprint it shows is the machine\'s, and answer "yes". Then try again.';

/** The one step after a failure Desktop recognises, for a host added by name or from ~/.ssh/config alike; null for any other failure. */
export function failureNextStep(
  failure: HostConnectFailure | HostInstallFailure,
  hostKind: HostEntry['kind'] = 'remote'
): string | null {
  if (failure.kind === 'hostKeyUnavailable') return HOST_KEY_OUTSIDE_STEP;
  if (hostKind === 'remote') {
    const runtimeStep = remoteRuntimeNextStep(failure);
    if (runtimeStep) return runtimeStep;
  }
  if (failure.kind === 'sshTooOldForHostKeys') {
    return 'Update OpenSSH on this computer to 7.6 or newer and try again. Or connect once with ssh in a terminal, check that the fingerprint it shows is the machine\'s, and answer "yes".';
  }
  if (failure.kind === 'hostKeyMismatch') {
    return 'Another machine may be answering at this address. Check the fingerprint with whoever runs the machine, then try again: Desktop shows the key it presents now.';
  }
  if (failure.kind !== 'sshFailed') return null;
  return sshFailureNextStep(classifySshFailure(failure.stderrTail));
}

function remoteRuntimeNextStep(failure: HostConnectFailure | HostInstallFailure): string | null {
  switch (failure.kind) {
    case 'runtimeDownloadFailed':
      return RUNTIME_DOWNLOAD_NEXT_STEP[failure.reason];
    case 'hashMismatch':
      return 'Nothing was installed. Try again: Desktop fetches and checks the runtime again.';
    case 'diskFull':
      return 'Free up space in the home directory on this machine, then try again.';
    case 'runtimeMissing':
    case 'nodeMissing':
      return 'If the home directory is on a filesystem mounted noexec, ask whoever runs the machine to allow programs to run there, then try again.';
    case 'unsupportedLibc':
      return 'Connect a machine running a glibc-based Linux, such as Debian, Ubuntu or Fedora, or macOS.';
    default:
      return null;
  }
}

/** Retries before a retrying host shows why: the first is often a sleep or wake blip the next one fixes. */
const RETRY_FAILURE_FIRST_ATTEMPT = 2;

/**
 * Why a host that keeps retrying failed its latest attempt, to show beside its status; null when
 * there is nothing worth showing. Main records no failure for a dropped connection (HostLink.lose).
 */
export function retryFailure(state: HostConnectionState): HostConnectFailure | null {
  if (state.status !== 'reconnecting' && state.status !== 'offline') return null;
  const failure = state.lastFailure;
  if (!failure) return null;
  if (state.status === 'reconnecting' && state.attempt < RETRY_FAILURE_FIRST_ATTEMPT) return null;
  return failure;
}

export function hostStatusView(
  state: HostConnectionState,
  desktopVersion: string,
  now: number,
  hostKind: HostEntry['kind'] = 'remote'
): HostStatusView {
  switch (state.status) {
    case 'connecting':
      return { label: 'Connecting', tone: 'primary' };
    case 'reconnecting':
      return { label: 'Reconnecting', tone: 'warning', detail: `Attempt ${state.attempt}` };
    case 'connected':
      // Still usable while an update waits, so the pill stays Connected and the update shows in the detail and actions.
      return { label: 'Connected', tone: 'success', detail: hostBuildNote(state, desktopVersion) ?? undefined };
    case 'offline':
      return {
        label: `Offline ${formatLastSeen(state.lastSeenAt, now)}`,
        tone: 'neutral',
        detail: OFFLINE_DETAIL[state.reason],
      };
    case 'needsInstall':
      return { label: 'Not installed', tone: 'neutral', detail: 'The host program is not on this machine yet.' };
    case 'needsUpdate':
      return {
        label: state.required ? 'Update required' : 'Update available',
        tone: state.required ? 'warning' : 'primary',
        detail: updateTargetNote(desktopVersion) ?? undefined,
      };
    case 'needsSignIn':
      return { label: 'Needs sign-in', tone: 'warning', detail: 'Sign in so the host can use your account.' };
    case 'accountMismatch':
      return {
        label: 'Different account',
        tone: 'danger',
        detail: 'The host is signed in to another Bike4Mind account than this app.',
      };
    case 'failed':
      return { label: 'Failed', tone: 'danger', detail: failureTitle(state.failure, hostKind) };
  }
}

/** Actions that stop something are never the highlighted one. */
const QUIET: ReadonlySet<HostAction> = new Set(['disconnect', 'uninstall', 'remove']);

/**
 * The one action drawn filled, or null for none: the first offered, unless it stops something. A
 * connected host already works, so only Update is pressed for it; Reconnect and the opt-in
 * installDesktopBuild (which can interrupt another Desktop's host) stay outlined.
 */
export function primaryHostAction(state: HostConnectionState, actions: readonly HostAction[]): HostAction | null {
  const first = actions[0];
  if (first === undefined || QUIET.has(first)) return null;
  if (state.status === 'connected' && first !== 'update') return null;
  return first;
}

const OFFLINE_RECOVERY: Record<HostOfflineReason, HostAction> = {
  disconnected: 'connect',
  signedOut: 'signInApp',
  noNetwork: 'reconnect',
  unreachable: 'reconnect',
};

/** The fix a composer offers for a host that cannot take work; null when only waiting helps. */
export function sendBlockAction(state: HostConnectionState): 'reconnect' | 'signInApp' | null {
  if (state.status === 'offline') return state.reason === 'signedOut' ? 'signInApp' : 'reconnect';
  return state.status === 'failed' ? 'reconnect' : null;
}

/**
 * The action buttons a host in this state offers, in display order; primaryHostAction picks the
 * filled one. The local host offers only an install or an update of its daemon (main/host/local),
 * never disconnect or remove; the in-process local host is always this Desktop's version, so it
 * offers none.
 */
export function hostActions(entry: HostEntry, desktopVersion: string): HostAction[] {
  if (entry.kind === 'local') return localHostActions(entry.state, desktopVersion);
  const { state } = entry;
  switch (state.status) {
    case 'connecting':
      return ['disconnect'];
    case 'reconnecting':
      return [...keyReview(state), 'reconnect', 'disconnect', 'uninstall'];
    case 'connected':
      return [...buildActions(state, desktopVersion), 'reconnect', 'disconnect', 'uninstall'];
    case 'offline':
      return [...keyReview(state), OFFLINE_RECOVERY[state.reason], 'uninstall', 'remove'];
    case 'needsInstall':
      return ['install', 'remove'];
    case 'needsUpdate':
      return ['update', 'uninstall', 'remove'];
    case 'needsSignIn':
      return ['signIn', 'disconnect', 'uninstall', 'remove'];
    case 'accountMismatch':
      return ['disconnect', 'uninstall', 'remove'];
    case 'failed':
      // Reconnecting would stop at the same unknown key; reviewing it is the way on, and ssh
      // cannot reach the machine to uninstall until the key is trusted.
      return awaitsHostKeyReview(state.failure) ? ['reviewHostKey', 'remove'] : ['reconnect', 'uninstall', 'remove'];
  }
}

/** A saved host whose retries stop at an unknown host key retries in vain until the user reviews it. */
function keyReview(state: HostConnectionState): HostAction[] {
  const failure = retryFailure(state);
  return failure && awaitsHostKeyReview(failure) ? ['reviewHostKey'] : [];
}

/** Whether a connection stopped because neither the user nor Desktop knows the machine's host key yet. */
export function awaitsHostKeyReview(failure: HostConnectFailure): boolean {
  return failure.kind === 'sshFailed' && classifySshFailure(failure.stderrTail) === 'hostKeyUnknown';
}

/** What a connected host's build offers: an update when it is older, this Desktop's build when it is a different one. */
function buildActions(state: HostConnectionState, desktopVersion: string): HostAction[] {
  if (updateAvailable(state, desktopVersion)) return ['update'];
  return differentBuildInstalled(state, desktopVersion) ? ['installDesktopBuild'] : [];
}

function localHostActions(state: HostConnectionState, desktopVersion: string): HostAction[] {
  if (state.status === 'needsInstall') return ['install'];
  return buildActions(state, desktopVersion);
}

/**
 * Whether the local host gets a row in Connections: only while its daemon needs installing or
 * updating, an install of it is running or failed, or its runtime cannot start. The in-process
 * local host reaches none of these, so with the daemon flag off the row never shows.
 */
export function localHostNeedsAttention(entry: HostEntry, desktopVersion: string, operationIdle: boolean): boolean {
  if (entry.kind !== 'local') return false;
  if (!operationIdle || hostActions(entry, desktopVersion).length > 0) return true;
  return entry.state.status === 'failed' && isLocalRuntimeFailure(entry.state.failure, entry.kind);
}

/** Where work can be sent right now: only a connected host takes it. */
export function hostAcceptsWork(state: HostConnectionState | undefined): boolean {
  return state?.status === 'connected';
}

/** The sentence under a disabled composer or a stale project: why nothing can be sent, in the state's own words. */
export function sendBlockedReason(label: string, state: HostConnectionState | undefined, now: number): string | null {
  return notConnected(label, state, now, 'Your message is kept; send it once the host is back.');
}

/** sendBlockedReason for a conversation that could not be read: it is read-only until the host is back. */
export function openBlockedReason(label: string, state: HostConnectionState | undefined, now: number): string | null {
  return notConnected(label, state, now, 'This conversation is read-only until it is back.');
}

function notConnected(label: string, state: HostConnectionState | undefined, now: number, then: string): string | null {
  if (!state || hostAcceptsWork(state)) return null;
  const view = hostStatusView(state, '', now);
  return `${label} is not connected (${view.label.toLowerCase()}). ${then}`;
}

/**
 * Who a host is signed in as: the name and email when the host reports them (1.4 on), then the
 * server. An older host reports only an opaque account id, so its line names the server alone.
 */
export function accountLine(account: HostAccount): string {
  if (!account) return 'Not signed in';
  const { displayName, email } = account;
  const who = displayName && email ? `${displayName} (${email})` : (displayName ?? email);
  let server: string | null = null;
  try {
    server = new URL(account.environmentUrl).host;
  } catch {
    // Not a URL: the line names whoever it can without it.
  }
  if (who && server) return `Signed in as ${who} on ${server}`;
  if (who) return `Signed in as ${who}`;
  return server ? `Signed in on ${server}` : 'Signed in';
}

/** The few words beside a host's name in the sidebar; null when it is connected and current. */
export function hostBadgeText(state: HostConnectionState, desktopVersion: string, now: number): string | null {
  if (state.status === 'connected') return updateAvailable(state, desktopVersion) ? 'update' : null;
  if (state.status === 'needsSignIn') return 'sign in';
  return hostStatusView(state, desktopVersion, now).label.toLowerCase();
}
