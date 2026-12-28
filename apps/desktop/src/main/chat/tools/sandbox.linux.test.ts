import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:os', async importOriginal => ({
  ...(await importOriginal<typeof import('node:os')>()),
  platform: () => 'linux',
}));
vi.mock('./sandboxBubblewrap', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandboxBubblewrap')>()),
  bubblewrapPath: vi.fn(() => '/usr/bin/bwrap'),
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
}));

import { bubblewrapPath } from './sandboxBubblewrap';
import { protectedOnlyCommand, sandboxAvailable, sandboxCommand } from './sandbox';

let home: string;
let project: string;

function at(args: readonly string[], ...words: string[]): number {
  return args.findIndex((_, index) => words.every((word, offset) => args[index + offset] === word));
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'b4m-linux-home-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
  project = join(home, 'project');
  await mkdir(project, { recursive: true });
  vi.mocked(bubblewrapPath).mockReturnValue('/usr/bin/bwrap');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('the Linux launcher', () => {
  it('is offered only where bubblewrap works', () => {
    expect(sandboxAvailable()).toBe(true);

    vi.mocked(bubblewrapPath).mockReturnValue(null);

    expect(sandboxAvailable()).toBe(false);
  });

  it('runs the command under bwrap in its own network namespace, with no denial tag to watch', async () => {
    const launch = await sandboxCommand('echo hi', [project], []);

    expect(launch.executable).toBe('/usr/bin/bwrap');
    expect(launch.sandboxed).toBe(true);
    expect(launch.denialTag).toBeUndefined();
    expect(launch.args).toContain('--unshare-net');
    expect(launch.args.slice(-3)).toEqual(['bash', '-c', 'echo hi']);
    await launch.cleanup();
  });

  it('binds only the granted folders writable', async () => {
    const launch = await sandboxCommand('true', [project], []);

    expect(at(launch.args, '--bind', project, project)).toBeGreaterThan(-1);
    expect(launch.args.filter(arg => arg === '--bind')).toHaveLength(1);
  });

  it('cannot read or write a secret store inside a granted folder', async () => {
    await mkdir(join(home, '.ssh'));
    await mkdir(join(home, '.aws'));

    const launch = await sandboxCommand('true', [home], []);

    expect(at(launch.args, '--tmpfs', join(home, '.ssh'))).toBeGreaterThan(-1);
    expect(at(launch.args, '--tmpfs', join(home, '.aws'))).toBeGreaterThan(-1);
  });

  it('hides the login token files in the sandbox only, and leaves ~/.npmrc', async () => {
    vi.stubEnv('GH_CONFIG_DIR', undefined);
    vi.stubEnv('XDG_CONFIG_HOME', undefined);
    const gh = join(home, '.config', 'gh');
    const files = ['.git-credentials', '.netrc', join('.docker', 'config.json')].map(name => join(home, name));
    await mkdir(gh, { recursive: true });
    await mkdir(join(home, '.docker'));
    for (const file of [...files, join(gh, 'hosts.yml'), join(home, '.npmrc')]) await writeFile(file, 'fixture');

    const launch = await sandboxCommand('true', [project], []);
    const guarded = await protectedOnlyCommand('true', []);

    expect(at(launch.args, '--tmpfs', gh)).toBeGreaterThan(-1);
    expect(launch.args).not.toContain(join(gh, 'hosts.yml'));
    expect(launch.args).not.toContain(join(home, '.npmrc'));
    for (const file of files) expect(at(launch.args, '--ro-bind', '/dev/null', file), file).toBeGreaterThan(-1);
    for (const path of [gh, ...files]) expect(guarded.args, path).not.toContain(path);
  });

  it("hides the app's own data folder whatever was granted", async () => {
    const data = join(home, 'app-data');
    await mkdir(data);

    const launch = await sandboxCommand('true', [home], [data]);

    expect(at(launch.args, '--tmpfs', data)).toBeGreaterThan(at(launch.args, '--bind', home, home));
  });

  it('keeps a Claude config folder read-only, apart from its working-state folders', async () => {
    await mkdir(join(home, '.claude', 'todos'), { recursive: true });
    await writeFile(join(home, '.claude', 'settings.json'), '{}');

    const launch = await sandboxCommand('true', [home], []);
    const config = join(home, '.claude');
    const todos = join(config, 'todos');

    expect(at(launch.args, '--ro-bind', config, config)).toBeGreaterThan(at(launch.args, '--bind', home, home));
    expect(at(launch.args, '--bind', todos, todos)).toBeGreaterThan(at(launch.args, '--ro-bind', config, config));
  });

  it("keeps a project's .claude folder read-only whole, so a settings file that is not there yet cannot be made", async () => {
    await mkdir(join(project, '.claude'), { recursive: true });
    await writeFile(join(project, '.claude', 'settings.local.json'), '{}');

    const launch = await sandboxCommand('true', [project], []);

    const claude = join(project, '.claude');
    expect(at(launch.args, '--ro-bind', claude, claude)).toBeGreaterThan(at(launch.args, '--bind', project, project));
  });

  it("pins a repository's .git so it cannot be moved aside and recreated, and keeps its hooks and config read-only", async () => {
    await mkdir(join(project, '.git', 'hooks'), { recursive: true });
    await writeFile(join(project, '.git', 'config'), '');
    await writeFile(join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');

    const launch = await sandboxCommand('true', [project], []);

    const dotGit = join(project, '.git');
    const pinned = at(launch.args, '--bind', dotGit, dotGit);
    expect(pinned).toBeGreaterThan(at(launch.args, '--bind', project, project));
    for (const name of ['config', 'hooks']) {
      const path = join(dotGit, name);
      expect(at(launch.args, '--ro-bind', path, path)).toBeGreaterThan(pinned);
    }
    expect(launch.args).not.toContain(join(dotGit, 'HEAD'));
  });

  it('covers a nested repository and a nested .claude folder the same way', async () => {
    const nested = join(project, 'packages', 'inner');
    await mkdir(join(nested, '.git', 'hooks'), { recursive: true });
    await writeFile(join(nested, '.git', 'config'), '');
    await mkdir(join(nested, '.claude'), { recursive: true });
    await mkdir(join(project, 'node_modules', 'dep', '.git', 'hooks'), { recursive: true });

    const launch = await sandboxCommand('true', [project], []);

    expect(at(launch.args, '--bind', join(nested, '.git'), join(nested, '.git'))).toBeGreaterThan(-1);
    expect(at(launch.args, '--ro-bind', join(nested, '.git', 'hooks'), join(nested, '.git', 'hooks'))).toBeGreaterThan(
      -1
    );
    expect(at(launch.args, '--ro-bind', join(nested, '.claude'), join(nested, '.claude'))).toBeGreaterThan(-1);
    expect(launch.args.join('\n')).not.toContain('node_modules');
  });

  it("binds an install's folders writable and passes its environment on", async () => {
    const store = join(home, 'pnpm-store');
    await mkdir(store);

    const launch = await sandboxCommand('pnpm install', [project], [], undefined, false, {
      folders: [store],
      env: { PNPM_HOME: store },
    });

    expect(at(launch.args, '--bind', store, store)).toBeGreaterThan(-1);
    expect(launch.env).toEqual({ PNPM_HOME: store });
  });

  describe('with the proxy', () => {
    it('mounts the bridge and carries the proxy environment and git settings', async () => {
      const socketPath = join(home, 'proxy.sock');
      await writeFile(socketPath, '');

      const launch = await sandboxCommand('curl http://allowed.test/', [project], [], {
        env: { HTTPS_PROXY: 'http://call-x:x@127.0.0.1:41234' },
        gitConfig: [['http.proxy', 'http://call-x:x@127.0.0.1:41234']],
        bridge: { socketPath, port: 41_234 },
      });

      expect(at(launch.args, '--ro-bind', socketPath, '/tmp/b4m-proxy.sock')).toBeGreaterThan(-1);
      expect(launch.args.join('\n')).toContain('TCP-LISTEN:41234,bind=127.0.0.1');
      expect(launch.env).toEqual({ HTTPS_PROXY: 'http://call-x:x@127.0.0.1:41234' });
      expect(launch.gitConfig).toEqual([['http.proxy', 'http://call-x:x@127.0.0.1:41234']]);
    });

    it('stays in a network namespace of its own when there is no bridge', async () => {
      const launch = await sandboxCommand('curl http://allowed.test/', [project], [], {
        env: { HTTPS_PROXY: 'http://127.0.0.1:1' },
        gitConfig: [],
      });

      expect(launch.args).toContain('--unshare-net');
      expect(launch.args.join('\n')).not.toContain('socat');
    });
  });

  it('refuses to run when bubblewrap is gone, rather than running unconfined', async () => {
    vi.mocked(bubblewrapPath).mockReturnValue(null);

    await expect(sandboxCommand('true', [project], [])).rejects.toThrow(/bubblewrap is unavailable/);
    await expect(protectedOnlyCommand('true', [])).rejects.toThrow(/bubblewrap is unavailable/);
  });
});

describe('the Linux protected-locations route', () => {
  it('shares the host and covers the protected places read-only, the config folder whole', async () => {
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(join(home, '.claude', 'settings.json'), '{}');
    await writeFile(join(home, '.claude', 'notes.txt'), 'x');

    const launch = await protectedOnlyCommand('true', []);

    const config = join(home, '.claude');
    expect(launch.executable).toBe('/usr/bin/bwrap');
    expect(launch.args.slice(0, 4)).toEqual(['--die-with-parent', '--dev-bind', '/', '/']);
    expect(launch.args).not.toContain('--unshare-net');
    expect(at(launch.args, '--ro-bind', config, config)).toBeGreaterThan(-1);
  });

  it('covers the granted folders repositories and .claude folders too', async () => {
    await mkdir(join(project, '.git', 'hooks'), { recursive: true });
    await writeFile(join(project, '.git', 'config'), '');
    await mkdir(join(project, '.claude'), { recursive: true });

    const launch = await protectedOnlyCommand('true', [], 'default', [project]);

    for (const path of [join(project, '.git', 'hooks'), join(project, '.git', 'config'), join(project, '.claude')]) {
      expect(at(launch.args, '--ro-bind', path, path)).toBeGreaterThan(-1);
    }
    expect(at(launch.args, '--bind', join(project, '.git'), join(project, '.git'))).toBeGreaterThan(-1);
  });

  it('lets an agent CLI keep its own state: the engine variant reopens what the table does not protect', async () => {
    const config = join(home, '.claude');
    await mkdir(join(config, 'statsig'), { recursive: true });
    await mkdir(join(config, 'skills'), { recursive: true });
    await writeFile(join(config, 'settings.json'), '{}');

    const launch = await protectedOnlyCommand('claude -p hi', [], 'engine');

    expect(at(launch.args, '--bind', join(config, 'statsig'), join(config, 'statsig'))).toBeGreaterThan(
      at(launch.args, '--ro-bind', config, config)
    );
    expect(at(launch.args, '--bind', join(config, 'skills'), join(config, 'skills'))).toBe(-1);
    expect(at(launch.args, '--bind', join(config, 'settings.json'), join(config, 'settings.json'))).toBe(-1);
  });

  it("covers the app's own data folder read-only without hiding it", async () => {
    const data = join(home, 'app-data');
    await mkdir(data);

    const launch = await protectedOnlyCommand('true', [data]);

    expect(at(launch.args, '--ro-bind', data, data)).toBeGreaterThan(-1);
    expect(launch.args).not.toContain('--tmpfs');
  });
});

describe('what the Linux launcher covers beyond the named folders', () => {
  it('hides the Linux credential stores in a granted home folder', async () => {
    await mkdir(join(home, '.local', 'share', 'keyrings'), { recursive: true });
    await mkdir(join(home, '.password-store'));

    const launch = await sandboxCommand('true', [home], []);

    expect(at(launch.args, '--tmpfs', join(home, '.local', 'share', 'keyrings'))).toBeGreaterThan(-1);
    expect(at(launch.args, '--tmpfs', join(home, '.password-store'))).toBeGreaterThan(-1);
  });

  it("pins the folder above a nested repository's .git and a nested .claude folder, so renaming it fails", async () => {
    const nested = join(project, 'packages', 'app');
    await mkdir(join(nested, '.git', 'hooks'), { recursive: true });
    await mkdir(join(project, 'tools', 'cli', '.claude'), { recursive: true });
    const folders = [nested, join(project, 'packages'), join(project, 'tools', 'cli'), join(project, 'tools')];

    for (const launch of [
      await sandboxCommand('true', [project], []),
      await protectedOnlyCommand('true', [], 'default', [project]),
    ]) {
      for (const folder of folders) {
        expect(at(launch.args, '--bind', folder, folder), folder).toBeGreaterThan(-1);
      }
      expect(
        at(launch.args, '--ro-bind', join(project, 'tools', 'cli', '.claude'), join(project, 'tools', 'cli', '.claude'))
      ).toBeGreaterThan(at(launch.args, '--bind', join(project, 'tools', 'cli'), join(project, 'tools', 'cli')));
    }
  });

  describe('the scan for repositories and .claude folders', () => {
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it('finds a repository at its depth limit without logging', async () => {
      const deepest = join(project, 'a', 'b', 'c', 'd');
      await mkdir(join(deepest, '.git'), { recursive: true });

      const launch = await sandboxCommand('true', [project], []);

      expect(at(launch.args, '--bind', join(deepest, '.git'), join(deepest, '.git'))).toBeGreaterThan(-1);
      expect(warn).not.toHaveBeenCalled();
    });

    it('does not find one below its depth limit, and logs that it stopped there', async () => {
      const tooDeep = join(project, 'a', 'b', 'c', 'd', 'e');
      await mkdir(join(tooDeep, '.git'), { recursive: true });

      const launch = await sandboxCommand('true', [project], []);

      expect(at(launch.args, '--bind', join(tooDeep, '.git'), join(tooDeep, '.git'))).toBe(-1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('depth limit (4)');
      expect(String(warn.mock.calls[0]?.[0])).toContain(project);

      await sandboxCommand('true', [project], []);

      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('stops at its folder limit and logs it', async () => {
      await Promise.all(Array.from({ length: 3_050 }, (_, index) => mkdir(join(project, `d${index}`))));

      await sandboxCommand('true', [project], []);

      expect(String(warn.mock.calls[0]?.[0])).toContain('folder limit (3000)');
    });
  });
});
