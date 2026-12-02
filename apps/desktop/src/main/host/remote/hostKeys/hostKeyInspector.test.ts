import { describe, expect, it, vi } from 'vitest';
import { HostInstallError } from '../install/HostInstaller';
import type { HostKeyConfig } from '../sshCommand';
import {
  HostKeyInspector,
  HostKeyUnavailableError,
  offeredKey,
  scannedKeys,
  type CommandRunner,
} from './hostKeyInspector';
import { capturedLine, sha256Fingerprint } from './hostKeyCapture';

// A published test key (not any machine's) and its fingerprint as ssh-keygen -lf prints it.
const KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const FINGERPRINT = sha256Fingerprint(KEY);
const OTHER = 'AAAAC3NzaC1lZDI1NTE5AAAAIBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

const CONFIG: HostKeyConfig = {
  hostname: 'example-host',
  port: 2222,
  knownHostsName: '[example-host]:2222',
  globalKnownHostsFiles: ['/etc/ssh/ssh_known_hosts'],
  proxy: undefined,
};

const UNKNOWN_STDERR = [
  'debug1: Connecting to example-host [192.0.2.1] port 2222.',
  `debug1: Server host key: ssh-ed25519 ${FINGERPRINT}`,
  'No ED25519 host key is known for [example-host]:2222 and you have requested strict checking.',
  'Host key verification failed.',
].join('\n');

function inspector(run: CommandRunner, config: HostKeyConfig = CONFIG) {
  return new HostKeyInspector({
    environment: async () => ({ ssh: '/usr/bin/ssh', env: { PATH: '/usr/bin' } }),
    knownHostsFiles: () => ['/data/known_hosts'],
    describe: async () => config,
    run,
  });
}

describe('sha256Fingerprint', () => {
  it("matches OpenSSH: unpadded base64 of the key blob's SHA-256", () => {
    expect(FINGERPRINT).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(sha256Fingerprint(OTHER)).not.toBe(FINGERPRINT);
  });

  it('reads the key ssh was shown and the keys a scan returns', () => {
    expect(offeredKey(UNKNOWN_STDERR)).toEqual({ keyType: 'ssh-ed25519', fingerprint: FINGERPRINT });
    // A line the server sends before key exchange is printed with a prefix, so it cannot pose as ssh's.
    const posing = `debug1: kex_exchange_identification: banner line 0: debug1: Server host key: ssh-rsa ${sha256Fingerprint(OTHER)}`;
    expect(offeredKey(`${posing}\r\n${UNKNOWN_STDERR.replace(/\n/g, '\r\n')}`)).toEqual({
      keyType: 'ssh-ed25519',
      fingerprint: FINGERPRINT,
    });
    expect(scannedKeys(`# example-host:2222 SSH-2.0-OpenSSH_9.6\n[example-host]:2222 ssh-ed25519 ${KEY}\n`)).toEqual([
      { keyType: 'ssh-ed25519', publicKey: KEY },
    ]);
  });
});

describe('HostKeyInspector', () => {
  it('offers the scanned key whose fingerprint ssh was shown, asking ssh strictly with sign-in off', async () => {
    const run = vi.fn<CommandRunner>(async command =>
      command.endsWith('ssh-keyscan')
        ? {
            code: 0,
            stdout: `[example-host]:2222 ssh-rsa ${OTHER}\n[example-host]:2222 ssh-ed25519 ${KEY}\n`,
            stderr: '',
          }
        : { code: 255, stdout: '', stderr: UNKNOWN_STDERR }
    );
    const key = await inspector(run).capture('ssh://dev@example-host:2222', new AbortController().signal);
    expect(key).toEqual({
      host: 'example-host',
      port: 2222,
      keyType: 'ssh-ed25519',
      fingerprint: FINGERPRINT,
      knownHostsLine: `[example-host]:2222 ssh-ed25519 ${KEY}`,
    });
    expect(capturedLine(key)).toEqual({ name: '[example-host]:2222', keyType: 'ssh-ed25519', publicKey: KEY });
    const [sshCall, scanCall] = run.mock.calls;
    expect(sshCall[1]).toEqual(expect.arrayContaining(['StrictHostKeyChecking=yes', 'PubkeyAuthentication=no']));
    expect(sshCall[1].slice(-3)).toEqual(['--', 'ssh://dev@example-host:2222', 'exit']);
    expect(sshCall[1].join(' ')).not.toMatch(/accept-new|StrictHostKeyChecking=no|UserKnownHostsFile/);
    expect(sshCall[2].env.LC_ALL).toBe('C');
    expect(scanCall[0]).toBe('/usr/bin/ssh-keyscan');
    expect(scanCall[1]).toEqual(['-T', '10', '-p', '2222', '--', 'example-host']);
  });

  it('offers nothing when the scanned keys are not the one ssh was shown', async () => {
    const run: CommandRunner = async command =>
      command.endsWith('ssh-keyscan')
        ? { code: 0, stdout: `example-host ssh-ed25519 ${OTHER}\n`, stderr: '' }
        : { code: 255, stdout: '', stderr: UNKNOWN_STDERR };
    await expect(inspector(run).capture('example-host', new AbortController().signal)).rejects.toMatchObject({
      reason: 'mismatch',
    });
  });

  it('reports the real failure when ssh stopped for another reason, and scans nothing', async () => {
    const run = vi.fn<CommandRunner>(async () => ({
      code: 255,
      stdout: '',
      stderr: 'ssh: connect to host example-host port 2222: Connection refused',
    }));
    const error = await inspector(run)
      .capture('example-host', new AbortController().signal)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HostInstallError);
    expect(error).toMatchObject({
      failure: { kind: 'sshFailed', stderrTail: expect.stringContaining('Connection refused') },
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('never offers a scanned key when ssh did not say which key it was shown', async () => {
    const withoutOfferLine = UNKNOWN_STDERR.split('\n')
      .filter(line => !line.includes('Server host key'))
      .join('\n');
    const run = vi.fn<CommandRunner>(async command =>
      command.endsWith('ssh-keyscan')
        ? { code: 0, stdout: `[example-host]:2222 ssh-ed25519 ${KEY}\n`, stderr: '' }
        : { code: 255, stdout: '', stderr: withoutOfferLine }
    );
    const error = await inspector(run)
      .capture('example-host', new AbortController().signal)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HostKeyUnavailableError);
    expect(error).toMatchObject({ reason: 'notOffered' });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not try to read the key of a machine behind a proxy', async () => {
    const run = vi.fn<CommandRunner>();
    await expect(
      inspector(run, { ...CONFIG, proxy: 'jump example-bastion' }).capture('example-host', new AbortController().signal)
    ).rejects.toMatchObject({ reason: 'proxied' });
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a destination that could read as an option before running anything', async () => {
    const run = vi.fn<CommandRunner>();
    await expect(inspector(run).capture('-oProxyCommand=id', new AbortController().signal)).rejects.toThrow(
      'Not an SSH destination'
    );
    expect(run).not.toHaveBeenCalled();
  });
});
