import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostInstallError } from '../install/HostInstaller';
import type { HostKeyConfig } from '../sshCommand';
import {
  HostKeyInspector,
  HostKeyUnavailableError,
  offeredKey,
  type CommandRunner,
  type RunResult,
} from './hostKeyInspector';
import { capturedLine, sha256Fingerprint } from './hostKeyCapture';

// A published test key (not any machine's) and its fingerprint as ssh-keygen -lf prints it.
const KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const FINGERPRINT = sha256Fingerprint(KEY);
const OTHER = 'AAAAC3NzaC1lZDI1NTE5AAAAIBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

const CONFIG: HostKeyConfig = {
  hostname: 'example-host',
  port: 2222,
  userKnownHostsFiles: ['/home/u/.ssh/known_hosts'],
  globalKnownHostsFiles: ['/etc/ssh/ssh_known_hosts'],
  proxy: undefined,
};

// What OpenSSH prints when accept-new takes a new key and sign-in (turned off) then stops.
const NEW_KEY_STDERR = [
  'debug1: Connecting to example-host [192.0.2.1] port 2222.',
  `debug1: Server host key: ssh-ed25519 ${FINGERPRINT}`,
  "Warning: Permanently added '[example-host]:2222' (ED25519) to the list of known hosts.",
  'debug1: No more authentication methods to try.',
  'dev@example-host: Permission denied (publickey,password).',
].join('\n');

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'inspector-test-'));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

/** The staging file the run was pointed at, from its UserKnownHostsFile option. */
const stagingFileOf = (args: string[]): string => {
  const option = args.find(arg => arg.startsWith('UserKnownHostsFile='));
  const match = option && /^UserKnownHostsFile="([^"]+)"$/.exec(option);
  if (!match) throw new Error('no staging file');
  return match[1];
};

/** A fake ssh that writes `lines` where accept-new would, then answers with `result`. */
const ssh = (lines: string[], result: RunResult) =>
  vi.fn<CommandRunner>(async (_command, args) => {
    if (lines.length > 0) await writeFile(stagingFileOf(args), `${lines.join('\n')}\n`);
    return result;
  });

function inspector(run: CommandRunner) {
  return new HostKeyInspector({
    environment: async () => ({ ssh: '/usr/bin/ssh', env: { PATH: '/usr/bin' } }),
    knownHostsFiles: () => ['/data/App Support/known_hosts'],
    describe: async () => CONFIG,
    run,
    temporaryDirectory: scratch,
  });
}

const capture = (run: CommandRunner, destination = 'example-host') =>
  inspector(run)
    .capture(destination, new AbortController().signal)
    .catch((caught: unknown) => caught);

describe('offeredKey', () => {
  it('reads the key ssh was shown, and only from its own line', () => {
    expect(sha256Fingerprint(OTHER)).not.toBe(FINGERPRINT);
    expect(offeredKey(NEW_KEY_STDERR)).toEqual({ keyType: 'ssh-ed25519', fingerprint: FINGERPRINT });
    // A line the server sends before key exchange is printed with a prefix, so it cannot pose as ssh's.
    const posing = `debug1: kex_exchange_identification: banner line 0: debug1: Server host key: ssh-rsa ${sha256Fingerprint(OTHER)}`;
    expect(offeredKey(`${posing}\r\n${NEW_KEY_STDERR.replace(/\n/g, '\r\n')}`)).toEqual({
      keyType: 'ssh-ed25519',
      fingerprint: FINGERPRINT,
    });
  });
});

describe('HostKeyInspector', () => {
  it('offers the one key ssh wrote to the staging file, under the name ssh wrote', async () => {
    const run = ssh([`[example-host]:2222 ssh-ed25519 ${KEY}`], { code: 255, stdout: '', stderr: NEW_KEY_STDERR });
    const key = await inspector(run).capture('ssh://dev@example-host:2222', new AbortController().signal);
    expect(key).toEqual({
      host: 'example-host',
      port: 2222,
      keyType: 'ssh-ed25519',
      fingerprint: FINGERPRINT,
      knownHostsLine: `[example-host]:2222 ssh-ed25519 ${KEY}`,
    });
    expect(capturedLine(key)).toEqual({ name: '[example-host]:2222', keyType: 'ssh-ed25519', publicKey: KEY });
  });

  it('offers the key of a machine behind a jump host, whose own ssh reports its key first', async () => {
    const stderr = [
      `debug1: Server host key: ssh-ed25519 ${sha256Fingerprint(OTHER)}`,
      "debug1: Host 'example-bastion' is known and matches the ED25519 host key.",
      NEW_KEY_STDERR,
    ].join('\n');
    const key = await capture(ssh([`example-host ssh-ed25519 ${KEY}`], { code: 255, stdout: '', stderr }));
    expect(key).toMatchObject({ fingerprint: FINGERPRINT, knownHostsLine: `example-host ssh-ed25519 ${KEY}` });
    // The other order would be the jump host's key on show: nothing is offered.
    const reversed = [NEW_KEY_STDERR, `debug1: Server host key: ssh-ed25519 ${sha256Fingerprint(OTHER)}`].join('\n');
    expect(
      await capture(ssh([`example-host ssh-ed25519 ${KEY}`], { code: 255, stdout: '', stderr: reversed }))
    ).toMatchObject({
      reason: 'mismatch',
    });
  });

  it('runs ssh with sign-in off and accept-new pointed only at a staging file, then removes it', async () => {
    const run = ssh([`example-alias ssh-ed25519 ${KEY}`], { code: 255, stdout: '', stderr: NEW_KEY_STDERR });
    const key = await inspector(run).capture('ssh://dev@example-host:2222', new AbortController().signal);
    expect(key).toMatchObject({ knownHostsLine: `example-alias ssh-ed25519 ${KEY}` });
    const [command, args, options] = run.mock.calls[0];
    expect(command).toBe('/usr/bin/ssh');
    expect(args).toEqual(
      expect.arrayContaining([
        'PreferredAuthentications=none',
        'PubkeyAuthentication=no',
        'IdentitiesOnly=yes',
        'IdentityFile=none',
        // No agent consulted or forwarded, nothing forwarded or run on either side.
        'IdentityAgent=none',
        'ForwardAgent=no',
        'ForwardX11=no',
        'ClearAllForwardings=yes',
        'RemoteCommand=none',
        'PermitLocalCommand=no',
        'StrictHostKeyChecking=accept-new',
        'HashKnownHosts=no',
        'CheckHostIP=no',
        'UpdateHostKeys=no',
        // The user's own and global files are read as global ones, so a known key writes nothing.
        'GlobalKnownHostsFile="/home/u/.ssh/known_hosts" "/etc/ssh/ssh_known_hosts" "/data/App Support/known_hosts"',
      ])
    );
    expect(stagingFileOf(args).startsWith(scratch)).toBe(true);
    expect(args).toContain('-N');
    expect(args.slice(-2)).toEqual(['--', 'ssh://dev@example-host:2222']);
    expect(args.join(' ')).not.toMatch(/StrictHostKeyChecking=(no|yes)/);
    expect(options.env.LC_ALL).toBe('C');
    expect(await readdir(scratch)).toEqual([]);
  });

  it.each([
    ['another key than the one reported', [`example-host ssh-ed25519 ${OTHER}`]],
    ['two lines', [`example-host ssh-ed25519 ${KEY}`, `example-host ssh-ed25519 ${KEY}`]],
    ['a hashed name', [`|1|abc=|def= ssh-ed25519 ${KEY}`]],
    ['another key type', [`example-host ssh-rsa ${KEY}`]],
    ['a line that does not parse', ['not a known_hosts line at all']],
    ['a marker line', [`@cert-authority example-host ssh-ed25519 ${KEY}`]],
  ])('offers nothing when ssh wrote %s', async (_case, lines) => {
    const error = await capture(ssh(lines, { code: 255, stdout: '', stderr: NEW_KEY_STDERR }));
    expect(error).toBeInstanceOf(HostKeyUnavailableError);
    expect(error).toMatchObject({ reason: 'mismatch' });
    expect(await readdir(scratch)).toEqual([]);
  });

  it('offers nothing when ssh did not say which key it was shown', async () => {
    const stderr = NEW_KEY_STDERR.split('\n')
      .filter(line => !line.includes('Server host key'))
      .join('\n');
    const error = await capture(ssh([`example-host ssh-ed25519 ${KEY}`], { code: 255, stdout: '', stderr }));
    expect(error).toMatchObject({ reason: 'mismatch' });
  });

  it('offers the key of a machine that let the run in without signing in, once ssh is stopped', async () => {
    // -N runs nothing there, so such a run only ends at the timeout (code null): the key still stands.
    const key = await capture(
      ssh([`example-host ssh-ed25519 ${KEY}`], { code: null, stdout: '', stderr: NEW_KEY_STDERR })
    );
    expect(key).toMatchObject({ fingerprint: FINGERPRINT, knownHostsLine: `example-host ssh-ed25519 ${KEY}` });
    const late = await capture(ssh([], { code: null, stdout: '', stderr: 'debug1: Connecting to example-host' }));
    expect(late).toMatchObject({ failure: { kind: 'sshFailed', detail: 'ssh did not finish in time' } });
  });

  it.each([
    'command-line line 0: unsupported option "accept-new".',
    'command-line: line 0: Bad configuration option: identityagent',
  ])('says this computer ssh is too old when it refuses an option: %s', async stderr => {
    const error = await capture(ssh([], { code: 255, stdout: '', stderr }));
    expect(error).toBeInstanceOf(HostKeyUnavailableError);
    expect(error).toMatchObject({ reason: 'sshTooOld' });
  });

  it('reports a changed key or a refused connection as that failure', async () => {
    const changed = await capture(
      ssh([], {
        code: 255,
        stdout: '',
        stderr: '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.',
      })
    );
    expect(changed).toBeInstanceOf(HostInstallError);
    expect(changed).toMatchObject({ failure: { kind: 'sshFailed', stderrTail: expect.stringContaining('CHANGED') } });
    const refused = await capture(
      ssh([], { code: 255, stdout: '', stderr: 'ssh: connect to host example-host port 2222: Connection refused' })
    );
    expect(refused).toMatchObject({ failure: { kind: 'sshFailed' } });
  });

  it('has no new key to offer when ssh reached sign-in without writing one', async () => {
    const known = await capture(
      ssh([], { code: 255, stdout: '', stderr: 'dev@example-host: Permission denied (publickey,password).' })
    );
    expect(known).toBeInstanceOf(HostKeyUnavailableError);
    expect(known).toMatchObject({ reason: 'notOffered' });
    // A jump host whose key is unknown: its own ssh checks it under the user's settings.
    const jump = await capture(
      ssh([], {
        code: 255,
        stdout: '',
        stderr: 'No ED25519 host key is known for example-bastion and you have requested strict checking.',
      })
    );
    expect(jump).toMatchObject({ reason: 'notOffered' });
  });

  it('refuses a destination that could read as an option before running anything', async () => {
    const run = vi.fn<CommandRunner>();
    expect(await capture(run, '-oProxyCommand=id')).toMatchObject({
      message: expect.stringContaining('Not an SSH destination'),
    });
    expect(run).not.toHaveBeenCalled();
  });
});
