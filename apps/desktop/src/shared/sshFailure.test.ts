import { describe, expect, it } from 'vitest';
import { classifySshFailure, sshFailureNextStep, sshMessageForDisplay, type SshFailureReason } from './sshFailure';

const CHANGED_BANNER = [
  '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
  '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
  '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
  'IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!',
].join('\n');

describe('classifySshFailure', () => {
  // Messages as OpenSSH prints them, run with LC_ALL=C. Where versions differ, both are listed.
  it.each<[string, string, SshFailureReason]>([
    [
      '9.x/10.x macOS',
      'ssh: Could not resolve hostname example-host: nodename nor servname provided, or not known',
      'nameNotResolved',
    ],
    ['8.9 glibc', 'ssh: Could not resolve hostname example-host: Name or service not known', 'nameNotResolved'],
    [
      '8.9 glibc',
      'ssh: Could not resolve hostname example-host: Temporary failure in name resolution',
      'nameNotResolved',
    ],
    ['any', 'ssh: connect to host example-host port 22: No route to host', 'unreachable'],
    ['any', 'ssh: connect to host example-host port 22: Network is unreachable', 'unreachable'],
    ['any', 'ssh: connect to host example-host port 2222: Connection refused', 'refused'],
    ['9.x/10.x macOS', 'ssh: connect to host example-host port 22: Operation timed out', 'timedOut'],
    ['8.9 glibc', 'ssh: connect to host example-host port 22: Connection timed out', 'timedOut'],
    ['8.x+', 'Connection timed out during banner exchange\nConnection to 192.0.2.1 port 22 timed out', 'timedOut'],
    [
      '8.x-10.x',
      'No ED25519 host key is known for example-host and you have requested strict checking.\nHost key verification failed.',
      'hostKeyUnknown',
    ],
    [
      '7.4',
      'No ECDSA host key is known for [example-host]:2222 and you have requested strict checking.\nHost key verification failed.',
      'hostKeyUnknown',
    ],
    [
      '8.x-10.x',
      `${CHANGED_BANNER}\nHost key for example-host has changed and you have requested strict checking.\nHost key verification failed.`,
      'hostKeyChanged',
    ],
    [
      '7.4',
      `${CHANGED_BANNER}\nECDSA host key for example-host has changed and you have requested strict checking.\nHost key verification failed.`,
      'hostKeyChanged',
    ],
    ['8.x-10.x', 'dev@example-host: Permission denied (publickey,password).', 'authFailed'],
    ['7.4', 'Permission denied (publickey).', 'authFailed'],
    ['any', 'dev@example-host: Permission denied (password,keyboard-interactive).', 'passwordOnly'],
    ['any', 'Received disconnect from 192.0.2.1 port 22:2: Too many authentication failures', 'authFailed'],
    // Not recognised: shown with ssh's own message, never a guessed title.
    ['8.x+', 'kex_exchange_identification: Connection closed by remote host', 'other'],
    ['7.4', 'ssh_exchange_identification: Connection closed by remote host', 'other'],
    ['any', '@@@ WARNING: REVOKED HOST KEY DETECTED! @@@\nHost key verification failed.', 'other'],
    ['any', 'Host key verification failed.', 'other'],
    ['any', '', 'other'],
  ])('%s: %j is %s', (_version, stderr, reason) => {
    expect(classifySshFailure(stderr)).toBe(reason);
  });

  it.each<SshFailureReason>(['nameNotResolved', 'unreachable', 'refused', 'timedOut', 'hostKeyUnknown', 'other'])(
    'sends %s back to a step in the app, not a terminal',
    reason => {
      expect(sshFailureNextStep(reason)).not.toMatch(/terminal|command below/i);
    }
  );
});

describe('sshMessageForDisplay', () => {
  it('drops debug lines and control characters, keeping the lines that say why', () => {
    const stderr =
      'debug1: Connecting to example-host\n\u001b[31mssh: connect to host\u0007 example-host port 22: Connection refused\r\n';
    expect(sshMessageForDisplay(stderr)).toBe('ssh: connect to host example-host port 22: Connection refused');
  });

  it('keeps the end of a long message', () => {
    const shown = sshMessageForDisplay(`${'x'.repeat(5000)}\nthe reason`);
    expect(shown).toHaveLength(2000);
    expect(shown.endsWith('the reason')).toBe(true);
  });
});
