import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireOutsideSandbox } from '../../../../vitest.sandboxGuard';
import { sandboxedHome } from '../../../../vitest.tempRoot';
import {
  buildProtectedOnlyProfile,
  protectedOnlyCommand,
  protectionFor,
  sandboxCommand,
  seatbeltAvailable,
  secretPaths,
  type SandboxedCommand,
} from './sandbox';
import { networkNeed } from './sandboxRouting';
import { scanShell } from './shellScan';
import { resolveLoginShellVariables } from './userPath';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: vi.fn(async () => ({})),
}));

const TOKEN = 'FIXTURE-TOKEN';
const TOKEN_FILES = ['.config/gh/hosts.yml', '.git-credentials', '.netrc', '.docker/config.json'];

let home: string;
let project: string;

function fixture(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${TOKEN}\n`);
  return path;
}

beforeEach(() => {
  home = realpathSync(sandboxedHome());
  project = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-login-tokens-')));
  for (const name of ['GH_CONFIG_DIR', 'XDG_CONFIG_HOME']) vi.stubEnv(name, undefined);
  for (const name of [...TOKEN_FILES, '.npmrc']) fixture(join(home, name));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(resolveLoginShellVariables).mockResolvedValue({});
  for (const name of ['.config', '.docker', '.git-credentials', '.netrc', '.npmrc']) {
    rmSync(join(home, name), { recursive: true, force: true });
  }
  rmSync(project, { recursive: true, force: true });
});

describe('login token files outside the full profile', () => {
  it('leaves the approval check and the protected-locations profile as they are', () => {
    const profile = buildProtectedOnlyProfile([]);
    for (const name of [...TOKEN_FILES, '.npmrc']) {
      const path = join(home, name);
      expect(protectionFor([path], 'read'), name).toBeUndefined();
      expect(secretPaths(), name).not.toContain(path);
      expect(profile, name).not.toContain(path);
    }
  });
});

describe('clients that log in from ~/.netrc unasked', () => {
  it.each(['wget https://example.com/x', 'http GET https://example.com'])(
    'keeps `%s` on the outside route only while the file exists',
    async command => {
      const need = async () => {
        const scan = await scanShell(command, project, [project]);
        return scan && networkNeed(scan);
      };
      expect(await need()).toBe('not-proxyable');
      rmSync(join(home, '.netrc'));
      expect(await need()).toBe('proxyable');
    }
  );
});

describe.skipIf(!seatbeltAvailable())('login token files under sandbox-exec', () => {
  beforeAll(requireOutsideSandbox);

  async function run(launch: SandboxedCommand): Promise<{ ok: boolean; output: string }> {
    const env = { PATH: process.env.PATH, HOME: home, TMPDIR: tmpdir(), ...launch.env };
    try {
      const { stdout, stderr } = await promisify(execFile)(launch.executable, launch.args, { cwd: project, env });
      return { ok: true, output: `${stdout}${stderr}` };
    } catch (error) {
      const failed = error as { stdout?: string; stderr?: string };
      return { ok: false, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
    } finally {
      await launch.cleanup();
    }
  }
  const inside = async (command: string, roots = [project]) => run(await sandboxCommand(command, roots, []));

  async function expectUnreadable(command: string, roots?: string[]): Promise<void> {
    // The echo shows the profile applied, so only the denied read can give the error.
    const result = await inside(`echo started; ${command}`, roots);
    expect(result.output, command).toContain('started\n');
    expect(result.output, command).toContain('Operation not permitted');
    expect(result.output, command).not.toContain(TOKEN);
  }

  it.each(TOKEN_FILES)('cannot read ~/%s, also when the home folder is shared', async name => {
    await expectUnreadable(`cat '${join(home, name)}'`);
    await expectUnreadable(`cat '${join(home, name)}'`, [home]);
  });

  it.each(TOKEN_FILES)('reads ~/%s under the protected-locations profile', async name => {
    const result = await run(await protectedOnlyCommand(`cat '${join(home, name)}'`, []));
    expect(result).toEqual({ ok: true, output: `${TOKEN}\n` });
  });

  it('still reads ~/.npmrc, which every pnpm command loads', async () => {
    expect(await inside(`cat '${join(home, '.npmrc')}'`)).toEqual({ ok: true, output: `${TOKEN}\n` });
  });

  it('still lists the home folder entries, so a tool that only checks for a file is not stopped', async () => {
    expect((await inside(`ls -l '${join(home, '.netrc')}' && test -f '${join(home, '.git-credentials')}'`)).ok).toBe(
      true
    );
  });

  it('cannot reach one by renaming, linking or respelling it', async () => {
    const netrc = join(home, '.netrc');
    await expectUnreadable(`mv '${netrc}' moved; cat moved`, [home, project]);
    await expectUnreadable(`ln '${netrc}' linked; cat linked`, [home, project]);
    await expectUnreadable(`ln -s '${netrc}' soft; cat soft`, [home, project]);
    await expectUnreadable(`mv '${join(home, '.docker')}' docker; cat docker/config.json`, [home, project]);
    if (existsSync(join(home, '.NETRC'))) await expectUnreadable(`cat '${join(home, '.NETRC')}'`);
  });

  it('cannot read the file a linked token file points at', async () => {
    const target = fixture(join(project, 'dotfiles', 'netrc'));
    rmSync(join(home, '.netrc'));
    symlinkSync(target, join(home, '.netrc'));
    await expectUnreadable(`cat '${target}'`);
  });

  it.each([
    ['GH_CONFIG_DIR', 'gh-config', 'gh-config/hosts.yml'],
    ['XDG_CONFIG_HOME', 'xdg', 'xdg/gh/hosts.yml'],
  ])('cannot read the gh folder %s names, set in the app or only in the login shell', async (name, folder, file) => {
    const hosts = fixture(join(project, file));
    vi.stubEnv(name, join(project, folder));
    await expectUnreadable(`cat '${hosts}'`);
    vi.stubEnv(name, undefined);
    vi.mocked(resolveLoginShellVariables).mockResolvedValue({ [name]: join(project, folder) });
    await expectUnreadable(`cat '${hosts}'`);
  });

  it('denies only the hosts file when GH_CONFIG_DIR is a shared folder itself', async () => {
    const hosts = fixture(join(project, 'hosts.yml'));
    writeFileSync(join(project, 'notes.txt'), 'notes\n');
    vi.stubEnv('GH_CONFIG_DIR', project);
    await expectUnreadable(`cat '${hosts}'`);
    expect(await inside('cat notes.txt')).toEqual({ ok: true, output: 'notes\n' });
  });

  it('gives gh a private config folder it can use in place of the denied one', async () => {
    const result = await inside(
      'ls "$GH_CONFIG_DIR" && echo ok > "$GH_CONFIG_DIR/config.yml" && cat "$GH_CONFIG_DIR/config.yml"'
    );
    expect(result).toEqual({ ok: true, output: 'ok\n' });
  });

  it("keeps a read-grant call's own gh config folder", async () => {
    const launch = await sandboxCommand('true', [project], [], { env: { GH_CONFIG_DIR: '/granted' }, gitConfig: [] });
    await launch.cleanup();
    expect(launch.env?.GH_CONFIG_DIR).toBe('/granted');
  });

  it('sets no gh config folder when the user has none', async () => {
    rmSync(join(home, '.config'), { recursive: true });
    const launch = await sandboxCommand('true', [project], []);
    await launch.cleanup();
    expect(launch.env).toBeUndefined();
  });
});
