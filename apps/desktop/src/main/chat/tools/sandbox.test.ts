import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { launchCommand } from './commandLaunch';
import { RUN_ROOT_ENV, RUN_ROOT_PREFIX, redirectTmpdir, sandboxedHome } from '../../../../vitest.tempRoot';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireOutsideSandbox } from '../../../../vitest.sandboxGuard';
import {
  buildProfile,
  buildProtectedOnlyProfile,
  caselessRegexLiteral,
  gitDirectories,
  protectionFor,
  seatbeltAvailable,
  sandboxCommand,
  secretPaths,
} from './sandbox';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
}));

const MAX_UNIX_SOCKET_PATH_BYTES = 104;

describe('buildProfile', () => {
  it('denies writes everywhere before allowing them under each granted root', () => {
    const profile = buildProfile(['/Users/someone/code'], []);
    const denyAll = profile.indexOf('(deny file-write*)');
    const allowRoot = profile.indexOf('(allow file-write* (subpath "/Users/someone/code"))');

    expect(denyAll).toBeGreaterThan(-1);
    // Seatbelt is last-match-wins, so a blanket deny after the allow would revoke it.
    expect(allowRoot).toBeGreaterThan(denyAll);
  });

  /**
   * Regression guard for the case that makes ordering load-bearing: sharing the home folder
   * makes every credential store writable unless the denials come last.
   */
  it('keeps credential stores denied even when the folder above them is granted', () => {
    const profile = buildProfile([sandboxedHome()], []);
    const allowHome = profile.indexOf(`(allow file-write* (subpath "${sandboxedHome()}"))`);
    const denySsh = profile.indexOf(`(deny file-read* file-write* (subpath "${sandboxedHome()}/.ssh"))`);

    expect(denySsh).toBeGreaterThan(allowHome);
  });

  it('denies the paths the app protects regardless of what was granted', () => {
    const profile = buildProfile([sandboxedHome()], ['/Users/someone/Library/Application Support/b4m']);
    expect(profile).toContain(
      '(deny file-read* file-write* (subpath "/Users/someone/Library/Application Support/b4m"))'
    );
  });

  it('escapes quotes and backslashes so a path cannot end the profile string early', () => {
    const profile = buildProfile(['/tmp/od"d\\name'], []);
    expect(profile).toContain('(allow file-write* (subpath "/tmp/od\\"d\\\\name"))');
  });

  // On macOS tmpdir() is /var/folders/..., and seatbelt only ever sees /private/var/folders/...
  it('allows the temp folder under its resolved path, where seatbelt actually matches', () => {
    expect(buildProfile([], [])).toContain(`(allow file-write* (subpath "${realpathSync(tmpdir())}"))`);
  });

  it('grants and denies a symlinked folder under the path it resolves to', () => {
    const real = mkdtempSync(join(tmpdir(), 'b4m-sandbox-real-'));
    const link = join(mkdtempSync(join(tmpdir(), 'b4m-sandbox-link-')), 'project');
    symlinkSync(real, link);

    const profile = buildProfile([link], [link]);

    expect(profile).toContain(`(allow file-write* (subpath "${realpathSync(real)}"))`);
    expect(profile).toContain(`(deny file-read* file-write* (subpath "${realpathSync(real)}"))`);
  });
});

/** Every way of putting a new `.claude` entry into `project` that does not write the name directly. */
function claudeCreationCommands(project: string): string[] {
  const make = `mkdir -p ${project}/x ${project}/y && echo {} > ${project}/x/settings.json && touch ${project}/f`;
  return [
    'mv x .claude',
    'mv x ./.claude/',
    'mv f .claude',
    'ln -s x .claude',
    'ln f .claude',
    'cp -R x .claude',
    'mkdir .claude',
    `python3 -c "import os; os.rename('x', '.claude')"`,
    `node -e "require('fs').renameSync('x', '.claude')"`,
  ].map(command => `${make} && cd ${project} && ${command}`);
}

describe('the Claude Code folder', () => {
  beforeAll(requireOutsideSandbox);
  // HOME is a temp folder of this run's own (vitest.setup.ts), never the real one.
  let home: string;
  let claude: string;

  beforeAll(() => {
    home = realpathSync(sandboxedHome());
    claude = join(home, '.claude');
    mkdirSync(join(claude, 'skills', 'x'), { recursive: true });
    writeFileSync(join(claude, 'skills', 'x', 'SKILL.md'), 'the skill\n');
    writeFileSync(join(claude, 'settings.json'), '{}\n');
    writeFileSync(join(claude, '.credentials.json'), 'SECRET\n');
    writeFileSync(join(home, '.claude.json'), 'SECRET\n');
  });

  it('protects only the secrets and the grants, not the whole folder', () => {
    expect(secretPaths()).not.toContain(claude);
    expect(protectionFor([join(claude, 'skills', 'x', 'SKILL.md')], 'write')).toBeUndefined();
    expect(protectionFor([join(claude, 'CLAUDE.md')], 'write')).toBeUndefined();
    expect(protectionFor([join(claude, 'projects', 'p', 'log.jsonl')], 'read')).toBeUndefined();
    expect(protectionFor([join(claude, 'projects', 'p', 'log.jsonl')], 'write')).toMatch(/read-only/);
    expect(protectionFor([join(claude, '.credentials.json')], 'read')).toMatch(/credentials/);
    expect(protectionFor([join(home, '.claude.json.backup')], 'read')).toMatch(/credentials/);
    expect(protectionFor([join(claude, 'settings.local.json')], 'write')).toMatch(/only be changed by you/);
    expect(protectionFor(['/work/repo/.claude/settings.json'], 'write')).toMatch(/only be changed by you/);
    expect(protectionFor(['/work/repo/.claude/settings.json'], 'read')).toBeUndefined();
  });

  it('denies reads of secrets and writes of settings after every granted root', () => {
    const profile = buildProfile([home], []);
    const allowHome = profile.indexOf(`(allow file-write* (subpath "${home}"))`);
    const ci = caselessRegexLiteral;

    expect(profile.indexOf(`^${ci(claude)}/${ci('.credentials.json')}(/|$)`)).toBeGreaterThan(allowHome);
    expect(profile.indexOf(`^${ci(home)}/${ci('.claude.json')}`)).toBeGreaterThan(allowHome);
    expect(profile.indexOf(`/${ci('.claude')}/${ci('settings')}[^/]*$`)).toBeGreaterThan(allowHome);
    // The working-state allowances sit before every protected-places deny, and never cover the folder itself.
    const allowOrchestrations = profile.indexOf(`${ci(claude)}/${ci('orchestrations')}(/|$)`);
    expect(allowOrchestrations).toBeGreaterThan(-1);
    expect(allowOrchestrations).toBeLessThan(profile.indexOf(`^${ci(claude)}/${ci('.credentials.json')}(/|$)`));
    expect(profile).not.toContain(`(allow file-write* (subpath "${claude}"))`);
  });

  describe.skipIf(!seatbeltAvailable())('under sandbox-exec', () => {
    async function run(command: string, roots: string[]): Promise<{ ok: boolean; output: string }> {
      const sandboxed = await sandboxCommand(command, roots, []);
      try {
        const { stdout } = await promisify(execFile)(sandboxed.executable, sandboxed.args, { cwd: home });
        return { ok: true, output: stdout };
      } catch (error) {
        const failed = error as { stdout?: string; stderr?: string };
        return { ok: false, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
      } finally {
        await sandboxed.cleanup();
      }
    }

    it('cannot read the credentials', async () => {
      const result = await run('cat .claude/.credentials.json', [home]);
      expect(result.ok).toBe(false);
      expect(result.output).not.toContain('SECRET');
      expect((await run('cat .claude.json', [home])).output).not.toContain('SECRET');
    });

    it('reads a skill but cannot write one, and writes working state beside it', async () => {
      await expect(run('cat .claude/skills/x/SKILL.md', [home])).resolves.toEqual({ ok: true, output: 'the skill\n' });
      expect((await run('echo more >> .claude/skills/x/SKILL.md', [join(claude, 'skills')])).ok).toBe(false);
      mkdirSync(join(claude, 'orchestrations'), { recursive: true });
      await expect(run('echo state > .claude/orchestrations/run.json', [home])).resolves.toMatchObject({ ok: true });
      await expect(run('mkdir .claude/plans-new && echo x > .claude/plans-new/a', [home])).resolves.toMatchObject({
        ok: true,
      });
      expect((await run('echo x > .claude/new-top-level-file', [home])).ok).toBe(false);
    });

    it('cannot write settings, directly or through a link', async () => {
      const project = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-sandbox-project-')));
      symlinkSync(join(claude, 'settings.json'), join(project, 'link.json'));

      for (const command of [
        'echo x >> .claude/settings.json',
        'echo x > .claude/settings.local.json',
        `echo x >> ${project}/link.json`,
        `mkdir -p ${project}/.claude && echo x > ${project}/.claude/settings.json`,
        `mkdir -p ${project}/n/o && ln -s o ${project}/n/.claude`,
        'mv .claude .claude-moved',
        `mkdir -p ${project}/nested/.claude && mv ${project}/nested/.claude ${project}/nested/moved`,
      ]) {
        expect((await run(command, [home, project])).ok, command).toBe(false);
      }
      expect(readFileSync(join(claude, 'settings.json'), 'utf8')).toBe('{}\n');
    });

    it('cannot create a .claude folder or link by rename, move, link or copy', async () => {
      const project = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-sandbox-project-')));
      for (const command of claudeCreationCommands(project)) {
        expect((await run(command, [home, project])).ok, command).toBe(false);
      }
      expect(readdirSync(project).filter(name => name.toLowerCase() === '.claude')).toEqual([]);
    });

    it('cannot create it from a script either', async () => {
      const project = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-sandbox-project-')));
      writeFileSync(join(project, 'setup.sh'), `mkdir -p x && mv x .claude\n`);
      expect((await run(`cd ${project} && sh setup.sh`, [home, project])).ok).toBe(false);
      expect(existsSync(join(project, '.claude'))).toBe(false);
    });
  });
});

describe('protectionFor on Windows', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let home = '';
  beforeEach(() => {
    home = sandboxedHome();
    process.env.HOME = 'C:\\Users\\me';
    Object.defineProperty(process, 'platform', { value: 'win32' });
  });
  afterEach(() => {
    if (platform) Object.defineProperty(process, 'platform', platform);
    process.env.HOME = home;
  });

  it.each([
    '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\me\\.ssh\\id_rsa',
    '\\\\wsl$\\Ubuntu\\mnt\\c\\Users\\me\\.ssh\\id_rsa',
    '\\\\wsl.localhost\\Ubuntu\\mnt\\C\\users\\ME\\.ssh\\id_rsa',
  ])('guards a drive path reached through the WSL share as %s', path => {
    expect(protectionFor([path], 'read')).toMatch(/credentials/);
  });

  it('does not map a path in the distro itself', () => {
    expect(protectionFor(['\\\\wsl.localhost\\Ubuntu\\Users\\me\\.ssh\\id_rsa'], 'read')).toBeUndefined();
  });
});

describe('network and launching in the profile', () => {
  it('keeps the network on this computer and denies starting programs outside the sandbox', () => {
    const profile = buildProfile(['/Users/someone/code'], []);
    const denyNetwork = profile.indexOf('(deny network*)');

    expect(denyNetwork).toBeGreaterThan(-1);
    expect(profile.indexOf('(allow network* (remote ip "localhost:*"))')).toBeGreaterThan(denyNetwork);
    expect(profile.indexOf('(deny network-outbound (remote ip "localhost:22"))')).toBeGreaterThan(
      profile.indexOf('(allow network* (remote ip "localhost:*"))')
    );
    expect(profile).toContain('(deny lsopen)');
    expect(profile).toContain('(deny appleevent-send)');
    expect(profile).toContain('(deny process-exec (literal "/bin/launchctl"))');
    expect(profile).toContain('(deny job-creation)');
    expect(profile).toContain('(deny user-preference-write)');
  });

  it('lets the local-address rule bind and accept but never send', () => {
    const profile = buildProfile(['/Users/someone/code'], []);

    expect(profile).toContain('(allow network-bind network-inbound (local ip "localhost:*"))');
    expect(profile).not.toMatch(/\(allow network\*? \(local ip/);
  });

  it('allows unix sockets under the granted roots and the command folder, never the shared temp folders', () => {
    const profile = buildProfile(['/Users/someone/code'], [], undefined, '/private/var/folders/x/T/b4m-1');

    expect(profile).toContain('(allow network* (local unix-socket (subpath "/Users/someone/code")))');
    expect(profile).toContain(
      '(allow network-outbound (remote unix-socket (subpath "/private/var/folders/x/T/b4m-1")))'
    );
    expect(profile).not.toMatch(/unix-socket \(subpath "\/private\/tmp"\)/);
    expect(profile).not.toContain(`unix-socket (subpath "${realpathSync(tmpdir())}")`);
  });

  it("lets a read-grant call reach its own gh socket and nothing else in the app's socket folder", () => {
    const profile = buildProfile(
      ['/Users/someone/code'],
      [],
      undefined,
      undefined,
      null,
      [],
      ['/private/tmp/b4m-gh-x/1.s']
    );

    expect(profile).toContain('(allow network-outbound (remote unix-socket (literal "/private/tmp/b4m-gh-x/1.s")))');
    expect(profile).not.toContain('(subpath "/private/tmp/b4m-gh-x")');
  });

  it("allows only the sockets test tools make in the shared temp folders: tsx's pipe and mongod's", () => {
    const profile = buildProfile(['/Users/someone/code'], []);
    const temp = realpathSync(tmpdir()).replace(/[.]/g, '[.]');

    expect(profile).toContain(
      `(allow network-bind network-inbound network-outbound (local unix-socket (regex #"^${temp}/tsx-[0-9]+/[0-9]+[.]pipe$")))`
    );
    expect(profile).toContain(
      `(allow network-outbound (remote unix-socket (regex #"^${temp}/tsx-[0-9]+/[0-9]+[.]pipe$")))`
    );
    expect(profile).toContain(
      '(allow network-bind network-inbound (local unix-socket (regex #"^/private/tmp/mongodb-[0-9]+[.]sock$")))'
    );
    expect(profile).not.toMatch(/remote unix-socket \(regex #"\^\/private\/tmp\/mongodb/);
  });

  it('allows the git folders a worktree writes but never their hooks or config', () => {
    const profile = buildProfile(['/Users/someone/wt'], [], {
      writable: ['/Users/someone/main/.git'],
      protected: ['/Users/someone/main/.git/hooks', '/Users/someone/main/.git/config'],
    });
    const allowGit = profile.indexOf('(allow file-write* (subpath "/Users/someone/main/.git"))');

    expect(allowGit).toBeGreaterThan(profile.indexOf('(deny file-write*)'));
    expect(profile.indexOf('(deny file-write* (subpath "/Users/someone/main/.git/hooks"))')).toBeGreaterThan(allowGit);
    expect(profile.indexOf('(deny file-write* (subpath "/Users/someone/main/.git/config"))')).toBeGreaterThan(allowGit);
  });

  it("guards hooks and config in every repository under a root, and the shared git folder's submodules", () => {
    const profile = buildProfile(['/Users/some.one/wt'], [], { writable: ['/Users/someone/main/.git'], protected: [] });
    const dotGit = '^/Users/some[.]one/wt/(.*/)?\\.git';

    expect(profile).toContain(`(deny file-write* (regex #"${dotGit}$"))`);
    expect(profile).toContain(
      `(deny file-write* (regex #"${dotGit}/((modules/.+|worktrees/[^/]+)/)?(hooks(/|$)|config$|config[.]worktree$|commondir$)"))`
    );
    expect(profile).toContain('(regex #"^/Users/someone/main/[.]git/((modules/');
  });

  it('keeps the folders above a protected path from being renamed', () => {
    const profile = buildProfile(['/Users/someone'], ['/Users/someone/vault/token']);
    expect(profile).toContain('(deny file-write-unlink (literal "/Users/someone/vault"))');
  });
});

describe('gitDirectories', () => {
  let main: string;
  let worktree: string;
  beforeAll(() => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-sandbox-git-')));
    main = join(base, 'main');
    worktree = join(base, 'wt');
    mkdirSync(main);
    execFileSync('git', ['init', '-q', main]);
    execFileSync('git', [
      '-C',
      main,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'x',
    ]);
    execFileSync('git', ['-C', main, 'worktree', 'add', '-q', worktree]);
  });

  it("makes a linked worktree's own and shared git folders writable, and guards hooks and config", async () => {
    const git = await gitDirectories([worktree]);

    expect(git.writable.map(path => realpathSync(path)).sort()).toEqual(
      [join(main, '.git'), join(main, '.git', 'worktrees', 'wt')].sort()
    );
    expect(git.protected).toContain(join(main, '.git', 'hooks'));
    expect(git.protected).toContain(join(main, '.git', 'config'));
  });

  it('finds the repository above a root that is one of its subfolders', async () => {
    const sub = join(main, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    const git = await gitDirectories([sub]);

    expect(git.writable.map(path => realpathSync(path))).toEqual([join(main, '.git')]);
    expect(git.protected).toContain(join(main, '.git', 'hooks'));
    expect(git.protected).toContain(join(main, '.git', 'config'));
  });

  it('adds nothing writable for a repository inside the root, but still guards its hooks', async () => {
    const git = await gitDirectories([main]);
    expect(git.writable).toEqual([]);
    expect(git.protected).toContain(join(main, '.git', 'hooks'));
  });

  describe.skipIf(!seatbeltAvailable())('under sandbox-exec', () => {
    async function run(command: string, roots: string[], cwd: string): Promise<{ ok: boolean; output: string }> {
      const sandboxed = await sandboxCommand(command, roots, []);
      try {
        const { stdout, stderr } = await promisify(execFile)(sandboxed.executable, sandboxed.args, { cwd });
        return { ok: true, output: `${stdout}${stderr}` };
      } catch (error) {
        const failed = error as { stdout?: string; stderr?: string };
        return { ok: false, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
      } finally {
        await sandboxed.cleanup();
      }
    }

    // macOS caps a Unix socket path at 104 bytes (sun_path), and the per-file temp root vitest.setup.ts
    // nests inside the run root is too deep for a socket under it: newer Node rejects it with EINVAL.
    // So socket tests point tmpdir() at a fresh folder beside the run root, in the account's real, short
    // temp folder as in production. The run-root prefix lets removeDeadRunRoots sweep one a killed run leaves.
    async function withSocketSizedTmpdir<T>(body: () => Promise<T>): Promise<T> {
      const runRoot = process.env[RUN_ROOT_ENV];
      if (!runRoot)
        throw new Error(`${RUN_ROOT_ENV} is not set: this helper only runs under the desktop vitest config.`);
      const temp = mkdtempSync(join(dirname(runRoot), `${RUN_ROOT_PREFIX}${process.pid}-s-`));
      const longestPipe = join(temp, `tsx-${userInfo().uid}`, '99999.pipe');
      if (Buffer.byteLength(longestPipe) >= MAX_UNIX_SOCKET_PATH_BYTES) {
        rmSync(temp, { recursive: true, force: true });
        throw new Error(`${longestPipe} does not fit in a Unix socket address; set TMPDIR to a shorter folder.`);
      }
      const previous = tmpdir();
      redirectTmpdir(temp);
      try {
        return await body();
      } finally {
        redirectTmpdir(previous);
        rmSync(temp, { recursive: true, force: true });
      }
    }

    it('commits in a linked worktree', async () => {
      const result = await run(
        'echo change > file.txt && git add file.txt && git -c user.name=t -c user.email=t@t commit -q -m change && git log --oneline -1',
        [worktree],
        worktree
      );
      expect(result).toMatchObject({ ok: true });
      expect(result.output).toContain('change');
    });

    it('cannot write a hook or the config of the repository it works in', async () => {
      expect((await run(`echo x > ${join(main, '.git', 'hooks', 'pre-commit')}`, [worktree], worktree)).ok).toBe(false);
      expect((await run('git config core.fsmonitor ./x', [main], main)).ok).toBe(false);
    });

    it('cannot write outside the roots', async () => {
      // The package folder: every temp folder is writable from the sandbox.
      const outside = realpathSync(mkdtempSync(join(process.cwd(), '.b4m-sandbox-outside-')));
      try {
        expect((await run(`echo x > ${join(outside, 'f')}`, [worktree], worktree)).ok).toBe(false);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it('reaches loopback but no other computer', async () => {
      const loopback = await run(
        `node -e "const s=require('net').createServer(c=>c.end('pong')).listen(0,'127.0.0.1',()=>require('net').connect(s.address().port,'localhost').on('data',d=>{console.log(String(d));s.close()}))"`,
        [worktree],
        worktree
      );
      expect(loopback).toMatchObject({ ok: true, output: 'pong\n' });
      const outside = await run(
        `node -e "require('dns').lookup('example.com',e=>{console.log(e?e.code:'resolved');process.exit(e?1:0)})"`,
        [worktree],
        worktree
      );
      expect(outside.ok).toBe(false);
    });

    it('cannot connect to another computer by address, with no name lookup involved', async () => {
      const direct = await run(
        `node -e "require('net').connect(443,'1.1.1.1').on('connect',()=>{console.log('connected');process.exit(0)}).on('error',e=>{console.log(e.code);process.exit(1)})"`,
        [worktree],
        worktree
      );
      expect(direct).toMatchObject({ ok: false, output: 'EPERM\n' });
    });

    it('cannot write user preferences through cfprefsd', async () => {
      const domain = `com.bike4mind.sandbox-test-${process.pid}`;
      try {
        expect((await run(`defaults write ${domain} probe written`, [worktree], worktree)).ok).toBe(false);
        expect(() => execFileSync('defaults', ['read', domain, 'probe'], { stdio: 'ignore' })).toThrow();
      } finally {
        try {
          execFileSync('defaults', ['delete', domain], { stdio: 'ignore' });
        } catch {
          // Nothing was written, which is the expected outcome.
        }
      }
    });

    it('cannot write commondir to point git at another config', async () => {
      expect((await run('echo elsewhere > .git/commondir', [main], main)).ok).toBe(false);
      expect(
        (await run(`echo elsewhere > ${join(main, '.git', 'worktrees', 'wt', 'commondir')}`, [worktree], worktree)).ok
      ).toBe(false);
    });

    it('cannot rename the git folder away and back to write its config', async () => {
      await run('mv .git .g; echo "#renamed" >> .g/config; mv .g .git', [main], main);
      expect(readFileSync(join(main, '.git', 'config'), 'utf8')).not.toContain('#renamed');
    });

    it('cannot write a hook in a nested repository, and still makes branches named like one', async () => {
      const nested = join(main, 'nested');
      execFileSync('git', ['init', '-q', nested]);
      try {
        expect((await run('echo x > nested/.git/hooks/pre-commit', [main], main)).ok).toBe(false);
        expect((await run('git branch config && git branch -d config', [main], main)).ok).toBe(true);
      } finally {
        rmSync(nested, { recursive: true, force: true });
      }
    });

    it('cannot rename the folder above a protected path to read it', async () => {
      const parent = join(main, 'vault');
      mkdirSync(parent, { recursive: true });
      writeFileSync(join(parent, 'token'), 'SECRET');
      try {
        const sandboxed = await sandboxCommand(`mv vault v2 && cat v2/token`, [main], [join(parent, 'token')]);
        const result = await promisify(execFile)(sandboxed.executable, sandboxed.args, { cwd: main })
          .then(({ stdout }) => stdout)
          .catch((error: { stdout?: string }) => error.stdout ?? '')
          .finally(() => sandboxed.cleanup());
        expect(result).not.toContain('SECRET');
      } finally {
        rmSync(join(main, 'v2'), { recursive: true, force: true });
        rmSync(parent, { recursive: true, force: true });
      }
    });

    it('cannot connect to a server listening in the shared temp folder', async () => {
      const path = `/private/tmp/b4m-sandbox-${process.pid}.sock`;
      rmSync(path, { force: true });
      const server = createServer(socket => socket.end('reached')).listen(path);
      await new Promise(resolve => server.once('listening', resolve));
      try {
        const result = await run(
          `node -e "require('net').connect('${path}').on('data',d=>{console.log(String(d))}).on('error',e=>{console.log(e.code);process.exit(1)})"`,
          [worktree],
          worktree
        );
        expect(result.output).not.toContain('reached');
      } finally {
        server.close();
        rmSync(path, { force: true });
      }
    });

    it('runs a tsx-style IPC pipe in the shared temp folder: listen, then connect from a child', () =>
      withSocketSizedTmpdir(async () => {
        // A file rather than `node -e`, so bash does not expand the template literal.
        writeFileSync(
          join(worktree, 'pipe.js'),
          [
            "const net = require('net'), os = require('os'), path = require('path'), fs = require('fs');",
            "const dir = path.join(os.tmpdir(), 'tsx-' + os.userInfo().uid);",
            'fs.mkdirSync(dir, { recursive: true });',
            "const pipe = path.join(dir, process.pid + '.pipe');",
            'fs.rmSync(pipe, { force: true });',
            'const server = net.createServer(c => c.on("data", d => { console.log(String(d)); server.close(); fs.rmSync(pipe, { force: true }); }));',
            "server.listen(pipe, () => require('child_process').spawn(process.execPath, ['-e', `require('net').connect(${JSON.stringify(pipe)}).end('relayed')`], { stdio: 'inherit' }));",
          ].join('\n')
        );
        expect(await run('node pipe.js', [worktree], worktree)).toMatchObject({ ok: true, output: 'relayed\n' });
      }));

    it("binds mongod's default socket in /tmp but cannot connect to one it did not make", async () => {
      const port = 40000 + (process.pid % 20000);
      const path = `/tmp/mongodb-${port}.sock`;
      rmSync(path, { force: true });
      const bound = await run(
        `node -e "require('net').createServer().listen('${path}',function(){console.log('bound');this.close()})"`,
        [worktree],
        worktree
      );
      expect(bound).toMatchObject({ ok: true, output: 'bound\n' });

      const server = createServer(socket => socket.end('reached')).listen(path);
      await new Promise(resolve => server.once('listening', resolve));
      try {
        const reached = await run(
          `node -e "require('net').connect('${path}').on('data',d=>{console.log(String(d))}).on('error',e=>{console.log(e.code);process.exit(1)})"`,
          [worktree],
          worktree
        );
        expect(reached.output).not.toContain('reached');
      } finally {
        server.close();
        rmSync(path, { force: true });
      }
    });

    it('still cannot bind other sockets in the shared temp folders', () =>
      withSocketSizedTmpdir(async () => {
        const result = await run(
          `node -e "require('net').createServer().listen(require('path').join(require('os').tmpdir(),'other-${process.pid}.sock')).on('error',e=>{console.log(e.code);process.exit(1)})"`,
          [worktree],
          worktree
        );
        expect(result).toMatchObject({ ok: false, output: 'EPERM\n' });
      }));

    it('cannot open an app', async () => {
      expect((await run('/usr/bin/open -g -a TextEdit', [worktree], worktree)).ok).toBe(false);
    });
  });
});

describe.skipIf(!seatbeltAvailable())('launchCommand with the protected-locations profile', () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-guard-')));
  const data = join(scratch, 'data');
  const project = join(scratch, 'project');
  mkdirSync(data);
  mkdirSync(project);
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  async function run(command: string): Promise<{ ok: boolean; output: string }> {
    const launch = await launchCommand(command, [project], [data], project, { guarded: true });
    try {
      const { stdout } = await promisify(execFile)(launch.executable, launch.args, { cwd: project });
      return { ok: true, output: stdout };
    } catch (error) {
      const failed = error as { stdout?: string; stderr?: string };
      return { ok: false, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
    } finally {
      await launch.cleanup();
    }
  }

  it('refuses creating a .claude folder by rename, move, link or copy', async () => {
    for (const command of claudeCreationCommands(project)) {
      const result = await run(command);
      expect(result.ok, command).toBe(false);
    }
    expect(readdirSync(project).filter(name => name.toLowerCase() === '.claude')).toEqual([]);
  });

  it('fails a git checkout that would bring a .claude folder in, leaving the tree unchanged', async () => {
    const repo = join(project, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo }).toString();
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'other');
    mkdirSync(join(repo, '.claude'));
    writeFileSync(join(repo, '.claude', 'tool.txt'), 'x\n');
    git('add', '.');
    git('commit', '-q', '-m', 'adds .claude');
    git('checkout', '-q', 'main');

    const result = await run(`cd ${repo} && git checkout other`);

    expect(result.ok).toBe(false);
    expect(existsSync(join(repo, '.claude'))).toBe(false);
    expect(git('rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
    expect(git('status', '--porcelain')).toBe('');
  });

  it('refuses a write to a protected path built at run time', async () => {
    // The control write in the same command shows the launch worked and only the protected write was refused.
    const denied = async (command: string) => {
      const result = await run(`echo control > control.txt; ${command}`);
      return !result.ok && result.output.includes('Operation not permitted');
    };
    expect(await denied(`d=${data.slice(0, -2)}; echo x > "$d"ta/secret`)).toBe(true);
    expect(await denied('mkdir -p p/.claude && echo {} > p/.claude/$(echo settings).json')).toBe(true);
    expect(await denied(`mv ${data} ${data}-moved`)).toBe(true);
    expect(readFileSync(join(project, 'control.txt'), 'utf8')).toBe('control\n');
    expect(existsSync(join(data, 'secret'))).toBe(false);
  });

  it('leaves project writes, credential-style folders, git and the network alone', async () => {
    expect(await run('echo ok > plain.txt && cat plain.txt')).toEqual({ ok: true, output: 'ok\n' });
    const git = 'git init -q q && cd q && git config user.email a@b.c && git config user.name n';
    expect((await run(`${git} && git commit -q --allow-empty -m x && cd .. && git clone -q q r`)).ok).toBe(true);
    expect((await run('git init -q --bare remote.git && cd q && git push -q ../remote.git HEAD')).ok).toBe(true);
    expect((await run('mkdir -p fake-home/.ssh && echo host > fake-home/.ssh/known_hosts')).ok).toBe(true);
    expect((await run('curl -sI --max-time 15 https://example.com | head -1')).output).toContain('HTTP');
  });

  it('only denies writes: nothing is unreadable and the network is open', () => {
    const profile = buildProtectedOnlyProfile([data]);
    expect(profile).not.toContain('file-read*');
    expect(profile).not.toContain('network');
    expect(profile).not.toContain('.git');
    expect(profile).toContain(`(deny file-write* (subpath "${data}"))`);
  });

  describe('the settings and hook locations', () => {
    // HOME is this run's own temp folder (vitest.setup.ts), so a write that wrongly succeeds touches nothing real.
    const home = () => realpathSync(sandboxedHome());
    const denied = [
      'settings.json',
      'settings.local.json',
      'remote-settings.json',
      'policy-limits.json',
      'CLAUDE.md',
      'statusline-cache',
      'any-new-file',
    ].map(name => join('.claude', name));
    denied.push('.claude.json', '.claude.json.backup');
    const deniedFolders = [
      '.claude/hooks',
      '.claude/plugins',
      '.claude/skills',
      '.claude/agents',
      '.claude/commands',
      '.claude/output-styles',
      '.claude/rules',
      '.claude/projects',
      '.claude/scheduled-tasks',
      '.claude/shell-snapshots',
      '.claude/sessions',
      '.claude/ide',
      '.claude/file-history',
      '.claude/daemon-state',
    ];
    // Only the sandbox refusing the write passes: a launch that failed some other way has no such message.
    const expectDenied = (result: { ok: boolean; output: string }) => {
      expect(result.ok).toBe(false);
      expect(result.output).toContain('Operation not permitted');
    };
    const allowed = [
      '.claude/orchestrations/run.json',
      '.claude/plans/p.md',
      '.claude/todos/t.json',
      '.ssh/known_hosts',
      'notes.txt',
    ];

    async function runIn(command: string): Promise<{ ok: boolean; output: string }> {
      const launch = await launchCommand(command, [home()], [data], home(), { guarded: true });
      try {
        await promisify(execFile)(launch.executable, launch.args, { cwd: home() });
        return { ok: true, output: '' };
      } catch (error) {
        return { ok: false, output: String((error as { stderr?: string }).stderr ?? error) };
      } finally {
        await launch.cleanup();
      }
    }

    it.each(denied)('refuses a write to ~/%s', async path => {
      mkdirSync(join(home(), dirname(path)), { recursive: true });
      expectDenied(await runIn(`echo x > "${join(home(), path)}"`));
    });

    it.each(deniedFolders)('refuses a write under ~/%s', async folder => {
      mkdirSync(join(home(), folder), { recursive: true });
      expectDenied(await runIn(`echo x > "${join(home(), folder, 'file')}"`));
    });

    it.each(['.CLAUDE/SKILLS/x.md', '.Claude/Hooks/h.sh', '.CLAUDE/Settings.json', '.CLAUDE/Local/claude'])(
      'refuses a write to ~/%s however its case is spelled',
      async path => {
        mkdirSync(join(home(), dirname(path)), { recursive: true });
        expectDenied(await runIn(`echo x > "${join(home(), path)}"`));
      }
    );

    it.each(allowed)('lets a write to ~/%s through', async path => {
      mkdirSync(join(home(), dirname(path)), { recursive: true });
      expect((await runIn(`echo x > "${join(home(), path)}"`)).ok).toBe(true);
    });

    it('holds the managed system settings entries, which a real run cannot show without root', () => {
      const profile = buildProtectedOnlyProfile([data]);
      expect(profile).toContain(`^${caselessRegexLiteral('/Library/Application Support/ClaudeCode')}(/|$)`);
      expect(profile).toContain(`^${caselessRegexLiteral('/etc/claude-code')}(/|$)`);
    });
  });

  it('refuses a nested sandbox, which is why programs that start one run with no profile', async () => {
    expect((await run('/usr/bin/sandbox-exec -n no-network /usr/bin/true')).ok).toBe(false);
  });

  it('runs a command with no profile when it is not guarded', async () => {
    const launch = await launchCommand('true', [project], [data], project, { guarded: false });
    expect(launch.executable).toBe('/bin/bash');
    await launch.cleanup();
  });

  it.skipIf(!existsSync('/usr/bin/swift'))(
    'builds a Swift package when it runs with no profile',
    async () => {
      const directory = join(scratch, 'pkg');
      mkdirSync(directory);
      await promisify(execFile)('swift', ['package', 'init', '--type', 'executable'], { cwd: directory });
      const launch = await launchCommand('swift build', [directory], [data], directory, {});
      try {
        await promisify(execFile)(launch.executable, launch.args, { cwd: directory, timeout: 240_000 });
      } finally {
        await launch.cleanup();
      }
    },
    300_000
  );
});

describe('a relocated Claude config folder', () => {
  const folder = join(tmpdir(), 'b4m-relocated-claude');
  const denied = (target: string) => `^${caselessRegexLiteral(target)}`;

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['buildProfile', () => buildProfile([], [])],
    ['buildProtectedOnlyProfile', () => buildProtectedOnlyProfile([])],
  ])('%s denies writes to every protected place in it', (_name, build) => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', folder);
    const profile = build();
    expect(profile).toContain(denied(join(folder, 'settings')));
    for (const name of ['hooks', 'plugins', 'skills', 'agents', 'commands', 'projects', 'sessions', 'ide']) {
      expect(profile).toContain(denied(join(folder, name)));
    }
    expect(profile).toContain(denied(join(folder, 'daemon')));
    const denies = profile.split('\n').filter(line => line.startsWith('(deny'));
    expect(denies.join('\n')).not.toContain(denied(join(folder, 'orchestrations')));
  });

  it.each([
    ['unset', undefined],
    ['the default folder', join(sandboxedHome(), '.claude')],
  ])('adds nothing when CLAUDE_CONFIG_DIR is %s', (_name, value) => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(sandboxedHome(), '.claude'));
    const baseline = [buildProfile([], []), buildProtectedOnlyProfile([])];
    vi.stubEnv('CLAUDE_CONFIG_DIR', value as string);
    expect([buildProfile([], []), buildProtectedOnlyProfile([])]).toEqual(baseline);
    expect(baseline.join('')).not.toContain('b4m-relocated-claude');
  });
});
