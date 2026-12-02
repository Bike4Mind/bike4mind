/**
 * Why ssh itself failed (exit 255), read from what it wrote to stderr. Desktop runs ssh in batch
 * mode, so every one of these ends the attempt instead of prompting; the reason picks the title
 * and the one next step the user is shown, for a host added by name and from ~/.ssh/config alike.
 *
 * The patterns are OpenSSH's own messages (not translated) and libc's error strings, which ssh is
 * run with LC_ALL=C to keep in English; both have been stable for many releases. Anything not
 * recognised is `other`, shown with ssh's own message (sshMessageForDisplay), never a guessed title.
 */
export type SshFailureReason =
  | 'nameNotResolved'
  | 'unreachable'
  | 'refused'
  | 'timedOut'
  | 'hostKeyUnknown'
  | 'hostKeyChanged'
  | 'passwordOnly'
  | 'authFailed'
  | 'other';

/**
 * Checked in order: a changed key also reports "No ... host key is known" for the new key's type
 * on some versions, so it comes first. A bare "Host key verification failed." (a revoked key, a
 * failing KnownHostsCommand) is not assumed to be an unknown key.
 */
const PATTERNS: readonly (readonly [SshFailureReason, RegExp])[] = [
  ['hostKeyChanged', /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for \S+ has changed/i],
  ['hostKeyUnknown', /No \S+ host key is known for \S+ and you have requested strict checking/i],
  [
    'nameNotResolved',
    /Could not resolve hostname|Name or service not known|nodename nor servname|No address associated/i,
  ],
  ['refused', /Connection refused/i],
  ['timedOut', /timed out/i],
  ['unreachable', /No route to host|Network is unreachable|Host is down|Network is down/i],
  ['authFailed', /Permission denied|Too many authentication failures|No more authentication methods/i],
];

/** The methods a "Permission denied (publickey,password)." line lists, or null when there is none. */
function offeredMethods(stderr: string): string[] | null {
  const match = /Permission denied \(([^)]*)\)/i.exec(stderr);
  return match ? match[1].split(',').map(method => method.trim().toLowerCase()) : null;
}

export function classifySshFailure(stderr: string): SshFailureReason {
  const reason = PATTERNS.find(([, pattern]) => pattern.test(stderr))?.[0] ?? 'other';
  if (reason !== 'authFailed') return reason;
  const methods = offeredMethods(stderr);
  return methods !== null && !methods.includes('publickey') ? 'passwordOnly' : 'authFailed';
}

export const SSH_FAILURE_TITLE: Record<SshFailureReason, string> = {
  nameNotResolved: 'The host name was not found',
  unreachable: 'The machine could not be reached',
  refused: 'The machine refused the SSH connection',
  timedOut: 'The connection timed out',
  hostKeyUnknown: "This machine's host key is not trusted yet",
  hostKeyChanged: "This machine's host key has changed",
  passwordOnly: 'This machine only allows password sign-in',
  authFailed: 'SSH sign-in was refused',
  other: 'SSH could not connect',
};

/**
 * The one thing to do next, in plain words, done in the app where it can be: the failure view
 * pairs it with the button that does it (try again, review the host key). It names a step outside
 * the app only where Desktop cannot take it: setting up a key, sign-in or SSH on the machine, or
 * a key change recorded in the user's own known_hosts, which Desktop never writes.
 */
export function sshFailureNextStep(reason: SshFailureReason): string {
  switch (reason) {
    case 'nameNotResolved':
      return 'Check the spelling, and that this computer is on a network where that name is known, then try again.';
    case 'unreachable':
      return 'Check that the machine is on and connected to a network this computer can reach, then try again.';
    case 'refused':
      return 'The machine answered but is not accepting SSH on that port. Turn on SSH (Remote Login on a Mac), check the port, then try again.';
    case 'timedOut':
      return 'Nothing answered. Check that the machine is awake, the address and port are right, and no firewall blocks SSH, then try again.';
    case 'hostKeyUnknown':
      return "Desktop has not connected to this machine before. Review its host key, and trust it if it matches the machine's.";
    case 'hostKeyChanged':
      return 'Desktop will not connect. A new key is expected after the machine is reinstalled, but it can also mean the connection is being intercepted. Confirm the new key with whoever runs the machine. If Desktop trusted the old key, remove this machine and add it again to review the new one; if the old key is in your own known_hosts, update it there once the new one is confirmed.';
    case 'passwordOnly':
      return 'Desktop signs in with SSH keys only. Set up key sign-in for this machine (for example with ssh-copy-id), then try again.';
    case 'authFailed':
      return 'Desktop signs in with your SSH keys or agent. Add your public key to the machine (for example with ssh-copy-id), or load your key into your SSH agent, then try again.';
    case 'other':
      return "SSH's own message is above. Try again once its cause is fixed.";
  }
}

// eslint-disable-next-line no-control-regex -- matching terminal escape sequences is the point
const ANSI_SEQUENCE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex -- removing control characters is the point
const CONTROL_CHARACTER = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Longest ssh message shown, in characters: ssh's last lines are the ones that say why. */
const MAX_SHOWN_MESSAGE = 2000;

/**
 * ssh's stderr made safe to show as plain text: its `-v` debug lines and control characters
 * (escape sequences included) removed, and kept to the last MAX_SHOWN_MESSAGE characters.
 */
export function sshMessageForDisplay(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .filter(line => !/^debug\d:/.test(line))
    .map(line => line.replace(ANSI_SEQUENCE, '').replace(CONTROL_CHARACTER, ''));
  const text = lines.join('\n').trim();
  return text.length > MAX_SHOWN_MESSAGE ? text.slice(-MAX_SHOWN_MESSAGE) : text;
}
