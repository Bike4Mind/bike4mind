import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bubblewrapArgs,
  escapeSocketPlaces,
  findExecutable,
  PROXY_SOCKET_IN_SANDBOX,
  type BubblewrapPlan,
} from './sandboxBubblewrap';

let base: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-bwrap-')));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function folder(...parts: string[]): Promise<string> {
  const path = join(base, ...parts);
  await mkdir(path, { recursive: true });
  return path;
}

async function file(...parts: string[]): Promise<string> {
  const path = join(base, ...parts);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, 'x');
  return path;
}

const plan = (overrides: Partial<BubblewrapPlan> = {}): BubblewrapPlan => ({
  command: 'echo hi',
  base: 'read-only',
  isolated: true,
  writable: [],
  readOnly: [],
  hidden: [],
  ...overrides,
});

/** The index of the first argument run `...words` in `args`, or -1. */
function at(args: readonly string[], ...words: string[]): number {
  return args.findIndex((_, index) => words.every((word, offset) => args[index + offset] === word));
}

describe('bubblewrapArgs', () => {
  it('mounts the whole file system read-only and gives an isolated call its own namespaces and a private /tmp', () => {
    const args = bubblewrapArgs(plan());

    expect(args.slice(0, 4)).toEqual(['--die-with-parent', '--ro-bind', '/', '/']);
    for (const flag of ['--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts']) {
      expect(args).toContain(flag);
    }
    expect(at(args, '--tmpfs', '/tmp')).toBeGreaterThan(-1);
    expect(at(args, '--proc', '/proc')).toBeGreaterThan(-1);
  });

  it('runs the command as one argument of bash, so nothing re-splits it', () => {
    const command = `echo "a b"; echo 'c' $HOME && true`;

    expect(bubblewrapArgs(plan({ command })).slice(-3)).toEqual(['bash', '-c', command]);
  });

  it('binds each granted folder writable after the private /tmp, so a folder under /tmp stays writable', async () => {
    const root = await folder('work');

    const args = bubblewrapArgs(plan({ writable: [root] }));

    expect(at(args, '--bind', root, root)).toBeGreaterThan(at(args, '--tmpfs', '/tmp'));
  });

  it('binds a parent folder before the folder inside it', async () => {
    const inner = await folder('outer', 'inner');
    const outer = join(base, 'outer');

    const args = bubblewrapArgs(plan({ writable: [inner, outer] }));

    expect(at(args, '--bind', outer, outer)).toBeLessThan(at(args, '--bind', inner, inner));
  });

  it('skips a path that does not exist, since bubblewrap cannot mount over nothing', () => {
    const missing = join(base, 'missing');

    const args = bubblewrapArgs(plan({ writable: [missing], readOnly: [missing], hidden: [missing] }));

    expect(args.filter(arg => arg === missing)).toEqual([]);
  });

  it('covers a protected place inside a granted folder read-only, after the folder is bound', async () => {
    const root = await folder('work');
    const hooks = await folder('work', '.git', 'hooks');

    const args = bubblewrapArgs(plan({ writable: [root], readOnly: [hooks] }));

    expect(at(args, '--ro-bind', hooks, hooks)).toBeGreaterThan(at(args, '--bind', root, root));
  });

  it('leaves a protected place outside every granted folder to the read-only base', async () => {
    const root = await folder('work');
    const elsewhere = await file('elsewhere', 'settings.json');

    const args = bubblewrapArgs(plan({ writable: [root], readOnly: [elsewhere] }));

    expect(args).not.toContain(elsewhere);
  });

  it('hides a folder behind an empty one and a file behind an empty file', async () => {
    const root = await folder('work');
    const secrets = await folder('work', 'secrets');
    const token = await file('work', 'token');

    const args = bubblewrapArgs(plan({ writable: [root], hidden: [secrets, token] }));

    expect(at(args, '--tmpfs', secrets)).toBeGreaterThan(at(args, '--bind', root, root));
    expect(at(args, '--ro-bind', '/dev/null', token)).toBeGreaterThan(at(args, '--bind', root, root));
  });

  it('does not mount a read-only place inside a hidden folder, which would be empty', async () => {
    const root = await folder('work');
    const secrets = await folder('work', 'secrets');
    const inside = await file('work', 'secrets', 'key');

    const args = bubblewrapArgs(plan({ writable: [root], hidden: [secrets], readOnly: [inside] }));

    expect(args).not.toContain(inside);
  });

  it('reopens a folder inside a read-only parent after the parent is covered', async () => {
    const root = await folder('home');
    const config = await folder('home', '.claude');
    const todos = await folder('home', '.claude', 'todos');

    const args = bubblewrapArgs(plan({ writable: [root], readOnly: [config], writableOver: [todos] }));

    expect(at(args, '--bind', todos, todos)).toBeGreaterThan(at(args, '--ro-bind', config, config));
  });

  it('hides the sockets that start a program outside the sandbox, in the home folder and under /run', async () => {
    vi.stubEnv('HOME', base);
    const colima = await folder('.colima');
    const dockerRun = await folder('.docker', 'run');
    const keep = await folder('.docker', 'config');

    const args = bubblewrapArgs(plan());

    expect(at(args, '--tmpfs', colima)).toBeGreaterThan(-1);
    expect(at(args, '--tmpfs', dockerRun)).toBeGreaterThan(-1);
    expect(args).not.toContain(keep);
    vi.unstubAllEnvs();
  });

  it('binds a pinned folder onto itself after the writable folders, and only inside one', async () => {
    const root = await folder('work');
    const dotGit = await folder('work', '.git');
    const outside = await folder('elsewhere', '.git');

    const args = bubblewrapArgs(plan({ writable: [root], pinned: [dotGit, outside] }));

    expect(at(args, '--bind', dotGit, dotGit)).toBeGreaterThan(at(args, '--bind', root, root));
    expect(args).not.toContain(outside);
  });

  it('puts a pinned folder before the places inside it, so they mount on top', async () => {
    const root = await folder('work');
    const dotGit = await folder('work', '.git');
    const hooks = await folder('work', '.git', 'hooks');

    const args = bubblewrapArgs(plan({ writable: [root], pinned: [dotGit], readOnly: [hooks] }));

    expect(at(args, '--bind', dotGit, dotGit)).toBeLessThan(at(args, '--ro-bind', hooks, hooks));
  });

  describe('network', () => {
    it('gives a call with no bridge no way out: a loopback of its own and nothing to relay to', () => {
      const args = bubblewrapArgs(plan());

      expect(args).toContain('--unshare-net');
      expect(args.join(' ')).not.toContain('socat');
      expect(args).not.toContain(PROXY_SOCKET_IN_SANDBOX);
    });

    it('mounts the bridge socket and relays the sandbox loopback to it on the proxy port', async () => {
      const socketPath = await file('bridge', 'proxy.sock');

      const args = bubblewrapArgs(plan({ bridge: { socketPath, port: 41_234 } }));

      expect(at(args, '--ro-bind', socketPath, PROXY_SOCKET_IN_SANDBOX)).toBeGreaterThan(at(args, '--tmpfs', '/tmp'));
      const [shell, flag, script, name, command] = args.slice(-5);
      expect([shell, flag, name, command]).toEqual(['bash', '-c', 'b4m-sandbox', 'echo hi']);
      expect(script).toContain(`TCP-LISTEN:${41_234},bind=127.0.0.1`);
      expect(script).toContain(`UNIX-CONNECT:${PROXY_SOCKET_IN_SANDBOX}`);
      expect(script).toContain('exec bash -c "$1"');
    });

    it('never shares the host network for a call that is isolated', async () => {
      const socketPath = await file('bridge', 'proxy.sock');

      expect(bubblewrapArgs(plan({ bridge: { socketPath, port: 1 } }))).toContain('--unshare-net');
    });
  });

  describe('the guard-only route', () => {
    it('keeps the host as it is and only covers the protected places read-only', async () => {
      const settings = await file('home', '.claude', 'settings.json');

      const args = bubblewrapArgs(plan({ base: 'writable', isolated: false, readOnly: [settings] }));

      expect(args.slice(0, 4)).toEqual(['--die-with-parent', '--dev-bind', '/', '/']);
      expect(args).not.toContain('--unshare-net');
      expect(args).not.toContain('--tmpfs');
      expect(at(args, '--ro-bind', settings, settings)).toBeGreaterThan(-1);
    });
  });
});

describe('findExecutable', () => {
  it('finds a program in a given folder and ignores a folder or a missing name', async () => {
    const bin = await folder('bin');
    const tool = join(bin, 'tool');
    await writeFile(tool, '#!/bin/sh\n', { mode: 0o755 });
    await folder('bin', 'directory');

    expect(findExecutable('tool', [bin])).toBe(tool);
    expect(findExecutable('directory', [bin])).toBeNull();
    expect(findExecutable('b4m-no-such-tool', [bin])).toBeNull();
  });

  it('skips a file that is not executable', async () => {
    const bin = await folder('bin');
    await writeFile(join(bin, 'plain'), 'x', { mode: 0o644 });

    expect(findExecutable('plain', [bin])).toBeNull();
  });
});

describe('the folders above a protected place', () => {
  it('are bound onto themselves inside a writable folder, so renaming one fails and the place stays put', async () => {
    const root = await folder('work');
    const place = await folder('work', 'a', 'b', 'protected');
    const a = join(root, 'a');
    const b = join(a, 'b');

    const args = bubblewrapArgs(plan({ writable: [root], readOnly: [place] }));

    expect(at(args, '--bind', a, a)).toBeGreaterThan(at(args, '--bind', root, root));
    expect(at(args, '--bind', b, b)).toBeGreaterThan(at(args, '--bind', a, a));
    expect(at(args, '--ro-bind', place, place)).toBeGreaterThan(at(args, '--bind', b, b));
    expect(args.filter(arg => arg === root)).toHaveLength(2);
  });

  it('cover a hidden place and a pinned one the same way', async () => {
    const root = await folder('work');
    const hiddenPlace = await folder('work', 'h', 'secret');
    const pinnedPlace = await folder('work', 'p', 'repo', '.git');

    const args = bubblewrapArgs(plan({ writable: [root], hidden: [hiddenPlace], pinned: [pinnedPlace] }));

    for (const parent of [join(root, 'h'), join(root, 'p'), join(root, 'p', 'repo')]) {
      expect(at(args, '--bind', parent, parent), parent).toBeGreaterThan(-1);
    }
  });

  it('leave alone the writable folder itself and everything above it on a read-only base', async () => {
    const root = await folder('outer', 'work');
    const place = await folder('outer', 'work', 'x', 'protected');

    const args = bubblewrapArgs(plan({ writable: [root], readOnly: [place] }));

    expect(args.filter(arg => arg === join(base, 'outer'))).toHaveLength(0);
    expect(at(args, '--bind', join(base, 'outer'), join(base, 'outer'))).toBe(-1);
    expect(args.filter(arg => arg === root)).toHaveLength(2);
  });

  it('are bound on a writable base too, up to a folder this process cannot rename', async () => {
    const place = await folder('h', 'g', 'protected');

    const args = bubblewrapArgs(plan({ base: 'writable', isolated: false, readOnly: [place] }));

    for (const parent of [join(base, 'h', 'g'), join(base, 'h'), base]) {
      expect(at(args, '--bind', parent, parent), parent).toBeGreaterThan(-1);
    }
    expect(at(args, '--bind', '/', '/')).toBe(-1);
  });
});

describe('the sockets hidden by name', () => {
  it('include a terminal multiplexer and the LXD and Incus sockets', () => {
    expect(escapeSocketPlaces()).toEqual(
      expect.arrayContaining(['/run/screen', '/var/snap/lxd', '/var/lib/lxd', '/var/lib/incus'])
    );
  });
});
