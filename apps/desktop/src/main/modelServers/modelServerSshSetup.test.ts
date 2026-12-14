import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createSshFetch, SSH_OLLAMA_URL, SshRefusedError } from '@bike4mind/local-models/servers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hostKeyOptions, type HostKeyConfig } from '../host/remote/sshCommand';
import { modelServerSshSetup } from './modelServerSshSetup';

const hostKeyConfig = (globalKnownHostsFiles: string[]): HostKeyConfig => ({
  hostname: 'gpu.lan',
  port: 22,
  userKnownHostsFiles: ['/home/me/.ssh/known_hosts'],
  globalKnownHostsFiles,
  proxy: undefined,
});

describe('modelServerSshSetup', () => {
  it("gives the same host-key options as Remote Connections, with the user's globals and Desktop's file", async () => {
    const describe = vi.fn(async () => hostKeyConfig(['/etc/ssh/ssh_known_hosts']));
    const setup = modelServerSshSetup({
      knownHostsFiles: ['/data/known_hosts'],
      environment: async () => ({ ssh: '/opt/homebrew/bin/ssh', env: { PATH: '/opt/homebrew/bin' } }),
      describe,
      platform: 'darwin',
    });
    const result = await setup('me@gpu.lan');
    expect(result.command).toBe('/opt/homebrew/bin/ssh');
    expect(result.hostKeyOptions).toEqual([
      'StrictHostKeyChecking=yes',
      'CheckHostIP=no',
      'UpdateHostKeys=no',
      'GlobalKnownHostsFile="/etc/ssh/ssh_known_hosts" "/data/known_hosts"',
    ]);
    expect(result.hostKeyOptions).toEqual(
      hostKeyOptions(['/etc/ssh/ssh_known_hosts'], ['/data/known_hosts'], 'darwin').filter(arg => arg !== '-o')
    );
    expect(describe).toHaveBeenCalledWith('me@gpu.lan', expect.objectContaining({ ssh: '/opt/homebrew/bin/ssh' }));
  });

  it('runs ssh -G and gives ssh only the model-servers environment allowlist', async () => {
    const describe = vi.fn(async () => hostKeyConfig([]));
    const env = { PATH: '/usr/local/bin:/usr/bin', HOME: '/home/me', SSH_AUTH_SOCK: '/agent', OPENAI_API_KEY: 'sk-x' };
    const setup = modelServerSshSetup({
      knownHostsFiles: ['/data/known_hosts'],
      environment: async () => ({ ssh: '/usr/bin/ssh', env }),
      describe,
      platform: 'linux',
    });
    const allowed = { PATH: '/usr/local/bin:/usr/bin', HOME: '/home/me', SSH_AUTH_SOCK: '/agent' };
    expect((await setup('gpu')).env).toEqual(allowed);
    expect(describe).toHaveBeenCalledWith('gpu', { ssh: '/usr/bin/ssh', env: allowed });
  });

  it('fails when there is no ssh, rather than falling back to another one', async () => {
    const setup = modelServerSshSetup({
      knownHostsFiles: ['/data/known_hosts'],
      environment: async () => {
        throw new Error('No ssh program was found on PATH.');
      },
      describe: async () => hostKeyConfig([]),
    });
    await expect(setup('gpu')).rejects.toThrow('No ssh program was found on PATH.');
  });
});

const SSHD = '/usr/sbin/sshd';
const SSH = '/usr/bin/ssh';
const run = promisify(execFile);

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

async function listening(port: number, deadline: number): Promise<boolean> {
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>(resolve => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (open) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

/**
 * The real ssh client against an unprivileged sshd on loopback that accepts no login: a key ssh trusts gets as far
 * as "Permission denied", a key it does not ends at host key verification. Needs OpenSSH's sshd, so not on Windows.
 */
describe.skipIf(process.platform === 'win32' || !existsSync(SSHD) || !existsSync(SSH))(
  'model servers over SSH, through the real ssh client',
  () => {
    let dir = '';
    let sshd: ChildProcess | undefined;
    let started = false;
    let hostLine = '';
    let otherLine = '';
    let userKnownHosts = '';
    let desktopKnownHosts = '';

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'b4m-sshd-'));
      const port = await freePort();
      await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'host_key')]);
      await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'other_key')]);
      const keyOf = async (file: string) => (await readFile(file, 'utf8')).split(' ').slice(0, 2).join(' ');
      hostLine = `[127.0.0.1]:${port} ${await keyOf(join(dir, 'host_key.pub'))}\n`;
      otherLine = `[127.0.0.1]:${port} ${await keyOf(join(dir, 'other_key.pub'))}\n`;
      await writeFile(
        join(dir, 'sshd_config'),
        [
          `HostKey ${join(dir, 'host_key')}`,
          `PidFile ${join(dir, 'sshd.pid')}`,
          'ListenAddress 127.0.0.1',
          `Port ${port}`,
          'StrictModes no',
          'UsePAM no',
          'AuthorizedKeysFile none',
          'PasswordAuthentication no',
          'KbdInteractiveAuthentication no',
          '',
        ].join('\n')
      );
      userKnownHosts = join(dir, 'user_known_hosts');
      desktopKnownHosts = join(dir, 'desktop_known_hosts');
      // The user's own ssh config, standing in for ~/.ssh/config and ~/.ssh/known_hosts.
      await writeFile(
        join(dir, 'ssh_config'),
        `Host b4m-test\n  HostName 127.0.0.1\n  Port ${port}\n  UserKnownHostsFile ${userKnownHosts}\n`
      );
      const wrapper = join(dir, 'ssh');
      await writeFile(wrapper, `#!/bin/sh\nexec ${SSH} -F '${join(dir, 'ssh_config')}' "$@"\n`);
      await chmod(wrapper, 0o755);
      sshd = spawn(SSHD, ['-D', '-e', '-f', join(dir, 'sshd_config')], { stdio: 'ignore' });
      started = await listening(port, Date.now() + 10_000);
    }, 30_000);

    afterAll(async () => {
      sshd?.kill('SIGTERM');
      if (dir) await rm(dir, { recursive: true, force: true });
    });

    const attempt = async (files: { user?: string; desktop?: string }): Promise<unknown> => {
      await writeFile(userKnownHosts, files.user ?? '');
      await writeFile(desktopKnownHosts, files.desktop ?? '');
      const setup = modelServerSshSetup({
        knownHostsFiles: [desktopKnownHosts],
        environment: async () => ({ ssh: join(dir, 'ssh'), env: process.env }),
      });
      // A home too long for a control socket, so the test never shares a connection through ~/.ssh/b4m.
      const fetch = createSshFetch(
        { destination: 'b4m-test', label: 'b4m-test', app: 'Desktop' },
        { setup, home: `/nonexistent/${'x'.repeat(120)}` }
      );
      return fetch(`${SSH_OLLAMA_URL}/api/version`).then(
        () => null,
        (error: unknown) => error
      );
    };
    const refusedLogin = /refused the SSH login/;
    const refusedHostKey = /host key/;

    it('refuses a host in neither known_hosts file', async ({ skip }) => {
      if (!started) skip('sshd did not start here');
      const failure = await attempt({});
      expect(failure).toBeInstanceOf(SshRefusedError);
      expect((failure as Error).message).toMatch(refusedHostKey);
    }, 30_000);

    it("accepts a host in the user's own known_hosts", async ({ skip }) => {
      if (!started) skip('sshd did not start here');
      expect(((await attempt({ user: hostLine })) as Error).message).toMatch(refusedLogin);
    }, 30_000);

    it("accepts a host trusted only in Desktop's known_hosts", async ({ skip }) => {
      if (!started) skip('sshd did not start here');
      expect(((await attempt({ desktop: hostLine })) as Error).message).toMatch(refusedLogin);
    }, 30_000);

    it('refuses a host whose key does not match the one either file has', async ({ skip }) => {
      if (!started) skip('sshd did not start here');
      for (const files of [{ user: otherLine }, { desktop: otherLine }]) {
        const failure = await attempt(files);
        expect(failure, JSON.stringify(Object.keys(files))).toBeInstanceOf(SshRefusedError);
        expect((failure as Error).message).toMatch(refusedHostKey);
      }
    }, 30_000);

    it('leaves both known_hosts files as they were', async ({ skip }) => {
      if (!started) skip('sshd did not start here');
      await attempt({ desktop: hostLine });
      expect(await readFile(userKnownHosts, 'utf8')).toBe('');
      expect(await readFile(desktopKnownHosts, 'utf8')).toBe(hostLine);
    }, 30_000);
  }
);
