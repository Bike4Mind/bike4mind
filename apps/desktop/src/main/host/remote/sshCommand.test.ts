import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isValidSshAlias,
  isValidSshDestination,
  hostKeyOptions,
  parseHostKeyConfig,
  parseSshG,
  REMOTE_CONNECT_COMMAND,
  REMOTE_SCRIPT_COMMAND,
  requireSshAlias,
  sshConnectArgs,
  sshScriptArgs,
} from './sshCommand';

describe('isValidSshAlias', () => {
  it.each(['devbox', 'devbox.local', 'me@devbox', 'build-01', 'gpu_box', '10.0.0.7', 'A'])('accepts %s', alias => {
    expect(isValidSshAlias(alias)).toBe(true);
  });

  it.each([
    ['an option', '-oProxyCommand=sh -c id'],
    ['a long option', '--help'],
    ['the end of options', '--'],
    ['a lone dash', '-'],
    ['a leading dot', '.hidden'],
    ['a leading at', '@devbox'],
    ['a space', 'dev box'],
    ['a newline', 'devbox\n-oProxyCommand=id'],
    ['a semicolon', 'devbox;id'],
    ['a command substitution', 'devbox$(id)'],
    ['backticks', '`id`'],
    ['a quote', "devbox'"],
    ['a pattern', 'dev*'],
    ['a negation', '!devbox'],
    ['a slash', 'dev/box'],
    ['a colon', 'devbox:22'],
    ['non-ASCII', 'd\u00e9vbox'],
    ['nothing', ''],
    ['too long', 'a'.repeat(256)],
  ])('refuses %s', (_what, alias) => {
    expect(isValidSshAlias(alias)).toBe(false);
  });

  it('requireSshAlias refuses anything but a valid string', () => {
    expect(requireSshAlias('devbox')).toBe('devbox');
    expect(() => requireSshAlias(['devbox'])).toThrow('Not an SSH host alias');
    expect(() => requireSshAlias('-oProxyCommand=id')).toThrow('Not an SSH host alias');
  });
});

const HOST_KEYS = ['-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile="/data/known_hosts"'];

describe('sshConnectArgs', () => {
  it('passes the alias after -- and runs only the fixed remote command', () => {
    const args = sshConnectArgs('devbox', HOST_KEYS, 'darwin');
    expect(args).toEqual([
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'ControlMaster=auto',
      '-o',
      'ControlPath=~/.b4m/desktop/cm/%C',
      '-o',
      'ControlPersist=60',
      ...HOST_KEYS,
      '--',
      'devbox',
      REMOTE_CONNECT_COMMAND,
    ]);
    expect(REMOTE_CONNECT_COMMAND).toBe('exec "$HOME/.b4m/host/bin/b4m-host" connect');
  });

  it("checks host keys strictly on every run and leaves the user's own known_hosts as configured", () => {
    const options = hostKeyOptions(['/etc/ssh/ssh_known_hosts'], ['/data/Application Support/b4m/known_hosts']);
    expect(options).toEqual([
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'CheckHostIP=no',
      '-o',
      'UpdateHostKeys=no',
      '-o',
      'GlobalKnownHostsFile="/etc/ssh/ssh_known_hosts" "/data/Application Support/b4m/known_hosts"',
    ]);
    const args = sshConnectArgs('devbox', options, 'linux').join(' ');
    expect(args).not.toMatch(/UserKnownHostsFile|accept-new|StrictHostKeyChecking=(no|off|ask)/i);
  });

  // `ssh -G` prints the configuration ssh would use without connecting anywhere.
  const hasSsh = spawnSync('ssh', ['-V']).status === 0;
  it.skipIf(!hasSsh).each(['accept-new', 'no'])(
    "stays strict under a user config that says StrictHostKeyChecking %s, keeping the user's own known_hosts",
    weaker => {
      const directory = mkdtempSync(join(tmpdir(), 'b4m-ssh-g-'));
      try {
        const config = join(directory, 'config');
        const userKnownHosts = join(directory, 'user_known_hosts');
        writeFileSync(
          config,
          `Host *\n  StrictHostKeyChecking ${weaker}\n  CheckHostIP yes\n  UpdateHostKeys yes\n  UserKnownHostsFile ${userKnownHosts}\n`
        );
        const desktopKnownHosts = join(directory, 'Application Support', 'known_hosts');
        const effective = execFileSync(
          'ssh',
          [
            '-G',
            '-F',
            config,
            ...hostKeyOptions(['/etc/ssh/ssh_known_hosts'], [desktopKnownHosts]),
            '--',
            'example-host',
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
        );
        expect(effective).toMatch(/^stricthostkeychecking true$/m);
        expect(effective).toMatch(/^checkhostip no$/m);
        expect(effective).toMatch(/^updatehostkeys false$/m);
        expect(effective).toContain(`userknownhostsfile ${userKnownHosts}\n`);
        expect(effective).toContain(`globalknownhostsfile /etc/ssh/ssh_known_hosts ${desktopKnownHosts}\n`);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it("gives ssh Desktop's file as one quoted value on Windows too, and the user's global files as ssh -G reported them", () => {
    const options = hostKeyOptions(
      ['__PROGRAMDATA__\\ssh\\ssh_known_hosts'],
      ['C:\\Users\\Example User\\AppData\\Roaming\\b4m\\known_hosts', '\\\\server\\share\\b4m\\known_hosts'],
      'win32'
    );
    expect(options).toHaveLength(8);
    expect(options[7]).toBe(
      'GlobalKnownHostsFile="__PROGRAMDATA__\\ssh\\ssh_known_hosts" "C:/Users/Example User/AppData/Roaming/b4m/known_hosts" "//server/share/b4m/known_hosts"'
    );
  });

  it("passes the user's default global files back unchanged, with Desktop's after them", () => {
    const config = parseHostKeyConfig(
      'example-host',
      'hostname example-host\nport 22\nglobalknownhostsfile /etc/ssh/ssh_known_hosts /etc/ssh/ssh_known_hosts2\n'
    );
    expect(
      hostKeyOptions(config.globalKnownHostsFiles, ['/data/Application Support/b4m/known_hosts'], 'darwin')
    ).toEqual([
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'CheckHostIP=no',
      '-o',
      'UpdateHostKeys=no',
      '-o',
      'GlobalKnownHostsFile="/etc/ssh/ssh_known_hosts" "/etc/ssh/ssh_known_hosts2" "/data/Application Support/b4m/known_hosts"',
    ]);
  });

  it('refuses a known_hosts path that could break out of its quotes', () => {
    expect(() => hostKeyOptions([], ['/data/"x'])).toThrow('Not a known_hosts path');
  });

  it('leaves multiplexing out on Windows, whose OpenSSH has none', () => {
    const args = sshConnectArgs('devbox', HOST_KEYS, 'win32');
    expect(args.join(' ')).not.toContain('Control');
    expect(args.slice(-3)).toEqual(['--', 'devbox', REMOTE_CONNECT_COMMAND]);
  });

  it('refuses an alias that is not valid before building anything', () => {
    expect(() => sshConnectArgs('-oProxyCommand=id', HOST_KEYS, 'linux')).toThrow('Not an SSH destination');
  });

  it('passes a typed target as one destination after --, port included', () => {
    for (const destination of [
      'dev@example-host',
      'ssh://dev@example-host:2222',
      'ssh://[2001:db8::1]:22',
      'ssh://[2001:db8::1]',
    ]) {
      const args = sshConnectArgs(destination, HOST_KEYS, 'linux');
      expect(args.slice(-3)).toEqual(['--', destination, REMOTE_CONNECT_COMMAND]);
      expect(args.indexOf('--')).toBe(args.length - 3);
    }
  });

  it.each([
    'ssh://-oProxyCommand=id',
    'dev@example-host:2222',
    'ssh://dev@example-host:2222/',
    'SSH://dev@example-host:2222',
    'ssh://dev@Example-Host:2222',
    'ssh://example-host:22;id',
    'example-host id',
    '2001:db8::1',
  ])('refuses %j, which is not a destination Desktop builds', destination => {
    expect(() => sshConnectArgs(destination, HOST_KEYS, 'linux')).toThrow('Not an SSH destination');
    expect(isValidSshDestination(destination)).toBe(false);
  });
});

describe('parseSshG', () => {
  it('reads hostname, user and port', () => {
    const output = 'host devbox\nhostname devbox.example.test\nuser rider\nport 2222\nidentityfile ~/.ssh/id_ed25519\n';
    expect(parseSshG('devbox', output)).toEqual({
      alias: 'devbox',
      hostname: 'devbox.example.test',
      user: 'rider',
      port: 2222,
    });
  });

  it('falls back to the alias and port 22 when ssh leaves them out', () => {
    expect(parseSshG('devbox', 'port nope\n')).toEqual({ alias: 'devbox', hostname: 'devbox', user: '', port: 22 });
  });

  it.each([
    ['proxyjump example-bastion\n', 'jump example-bastion'],
    ['proxycommand nc %h %p\n', 'command nc %h %p'],
    ['proxyjump none\nproxycommand none\n', undefined],
  ])('reads the hop in %j', (output, proxy) => {
    expect(parseSshG('devbox', `hostname example-host\n${output}`).proxy).toBe(proxy);
  });
});

describe('parseHostKeyConfig', () => {
  const output = (extra: string) =>
    `hostname example-host\nport 2222\nglobalknownhostsfile /etc/ssh/ssh_known_hosts /etc/ssh/ssh_known_hosts2\n${extra}`;

  it("names the key the way ssh looks it up, with the user's global files", () => {
    expect(parseHostKeyConfig('devbox', output('hostkeyalias none\n'))).toEqual({
      hostname: 'example-host',
      port: 2222,
      knownHostsName: '[example-host]:2222',
      globalKnownHostsFiles: ['/etc/ssh/ssh_known_hosts', '/etc/ssh/ssh_known_hosts2'],
      proxy: undefined,
    });
  });

  it('names a machine on port 22 by its host name alone, and one elsewhere as [host]:port', () => {
    const at = (port: number) =>
      parseHostKeyConfig('devbox', `hostname example-host\nport ${port}\nhostkeyalias none\n`).knownHostsName;
    expect(at(22)).toBe('example-host');
    expect(at(2222)).toBe('[example-host]:2222');
  });

  it('uses HostKeyAlias when the config sets one, and reports a hop', () => {
    const config = parseHostKeyConfig('devbox', output('hostkeyalias example-alias\nproxyjump example-bastion\n'));
    expect(config.knownHostsName).toBe('example-alias');
    expect(config.hostname).toBe('example-host');
    expect(config.proxy).toBe('jump example-bastion');
  });
});

describe('sshScriptArgs', () => {
  it('runs only the fixed script command, with the alias after --', () => {
    const args = sshScriptArgs('devbox', HOST_KEYS, 'linux');
    expect(args.slice(-3)).toEqual(['--', 'devbox', REMOTE_SCRIPT_COMMAND]);
    expect(args).toContain('BatchMode=yes');
    expect(REMOTE_SCRIPT_COMMAND).toBe('sh -s');
  });

  it('refuses an alias that could read as an option', () => {
    expect(() => sshScriptArgs('-oProxyCommand=x', HOST_KEYS, 'linux')).toThrow(/Not an SSH destination/);
  });
});
