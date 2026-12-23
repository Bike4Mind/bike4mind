import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { requireOutsideSandbox } from '../../../../vitest.sandboxGuard';
import { mustAskAgain, preflightPull, readPullCall, rememberMustAsk } from './pullPreflight';
import { seatbeltAvailable } from './sandbox';
import { bashExecute, shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (
    await exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
    })
  ).stdout;

let base: string;
beforeAll(async () => {
  requireOutsideSandbox();
  base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-pull-preflight-')));
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

let count = 0;
interface Fixture {
  project: string;
  other: string;
  origin: string;
}

const put = async (folder: string, path: string, text: string): Promise<void> => {
  await mkdir(dirname(join(folder, path)), { recursive: true });
  await writeFile(join(folder, path), text);
};

/** A project cloned from a bare origin, and a second clone that pushes `incoming` files to it. */
async function fixture(incoming: Record<string, string>): Promise<Fixture> {
  const folder = join(base, `f${count++}`);
  const origin = join(folder, 'origin.git');
  const project = join(folder, 'project');
  const other = join(folder, 'other');
  await mkdir(folder, { recursive: true });
  await git(folder, 'init', '-q', '--bare', '-b', 'main', origin);
  await git(folder, 'clone', '-q', origin, other);
  await put(other, 'src/index.ts', 'one\n');
  await put(other, '.claude/skills/s/SKILL.md', 'one\n');
  await put(other, '.mcp.json', '{}\n');
  await git(other, 'add', '.');
  await git(other, 'commit', '-q', '-m', 'first');
  await git(other, 'push', '-q', 'origin', 'HEAD:main');
  await git(folder, 'clone', '-q', origin, project);
  await git(project, 'config', 'user.name', 't');
  await git(project, 'config', 'user.email', 't@example.com');
  for (const [path, text] of Object.entries(incoming)) await put(other, path, text);
  await git(other, 'add', '.');
  await git(other, 'commit', '-q', '-m', 'second');
  await git(other, 'push', '-q', 'origin', 'HEAD:main');
  return { project, other, origin };
}

const realFetch =
  (cwd: string) =>
  async (command: string): Promise<string> => {
    try {
      await exec('/bin/sh', ['-c', command], { cwd });
      return '[exit 0]';
    } catch (error) {
      return `[exit 1]\n${error instanceof Error ? error.message : String(error)}`;
    }
  };

const verdictOf = async (command: string, project: string, fetch = realFetch(project)) => {
  const call = readPullCall(command, project);
  expect(call, command).not.toBeNull();
  return preflightPull(call!, fetch);
};

describe('reading a call that brings commits in', () => {
  it.each([
    ['git pull', ['@{u}']],
    ['git pull --rebase', ['@{u}']],
    ['git pull --ff-only origin main', ['FETCH_HEAD']],
    ['git merge origin/main', ['origin/main']],
    ['git fetch && git merge origin/main', ['origin/main']],
    ['git rebase origin/main', ['origin/main']],
  ])('reads %s', (command, targets) => {
    const call = readPullCall(command, '/p');
    expect(call?.targets).toEqual(targets);
    expect(call?.unreadable).toBe(false);
  });

  it.each([
    'git status',
    'ls',
    'git pull | tee out',
    'git pull; echo $(id)',
    'git commit -m "x" && git pull',
    'cp a b',
  ])('leaves %s unread', command => {
    expect(readPullCall(command, '/p')).toBeNull();
  });

  it.each([
    'cd sub && git pull',
    'pushd sub; git pull',
    'cd && git pull',
    'cd - && git pull',
    'cd -P /tmp && git pull',
  ])('cannot follow the folder change in %s, so the call asks instead of running blind', command => {
    expect(readPullCall(command, '/p')?.unreadable).toBe(true);
  });

  it.each(['X=1; git pull', 'popd && git pull', 'export A=b && git pull'])(
    'treats a shell-state step before the update in %s as unreadable',
    command => {
      expect(readPullCall(command, '/p')?.unreadable).toBe(true);
    }
  );

  it('reads one leading cd of an existing folder, joined by &&, against that folder', async () => {
    const { project } = await fixture({ 'x.txt': 'x\n' });
    const sub = join(project, 'docs');
    await mkdir(sub, { recursive: true });
    const fromParent = dirname(project);
    const rel = `${basename(project)}/docs`;
    const call = readPullCall(`cd ${rel} && git pull`, fromParent);
    expect(call?.unreadable).toBe(false);
    expect(call?.targets).toEqual(['@{u}']);
    expect(call?.directory).toBe(sub);
    // Anything but one leading `cd <folder> &&` asks: a semicolon, pushd, a second or a trailing move, a `..`.
    for (const command of [
      `cd ${rel}; git pull`,
      `pushd ${rel} && git pull`,
      `cd ${rel} && cd .. && git pull`,
      `cd ${rel} && git pull && cd ..`,
      `git fetch && cd ${rel} && git pull`,
      `cd ${rel}/.. && git pull`,
    ]) {
      expect(readPullCall(command, fromParent)?.unreadable, command).toBe(true);
    }
  });

  it('keeps an ordinary step after the pull quiet, and asks for one before it', async () => {
    const { project } = await fixture({ 'x.txt': 'x\n' });
    expect(readPullCall('git pull && pnpm install', project)?.unreadable).toBe(false);
    expect(readPullCall('git pull; git log -1', project)?.unreadable).toBe(false);
    // A step before the update that is not git stays unread, and runs as it always did.
    expect(readPullCall('pnpm install && git pull', project)).toBeNull();
    // A no-break space does not split a word in bash: this is not a `cd`, and `&&` stops the pull behind it.
    expect(readPullCall('cd\u00a0docs && git pull', project)).toBeNull();
  });

  it.each([
    'git checkout other && git pull',
    'git switch other && git pull',
    'git remote set-url origin x && git pull',
    'git config pull.rebase true && git pull',
    'git branch -u origin/other && git pull',
    'git stash && git pull',
    'git reset --hard && git pull',
  ])('asks when a git step before the update can change what it brings in: %s', async command => {
    const { project } = await fixture({ 'x.txt': 'x\n' });
    const call = readPullCall(command, project);
    expect(call?.unreadable, command).toBe(true);
    expect(call?.fetches, command).toEqual([]);
  });

  it.each([
    'git fetch origin && git merge origin/main',
    'git status && git pull',
    'git log -1 && git pull',
    'git diff && git pull',
    'git show HEAD && git pull',
    'git rev-parse HEAD && git pull',
    'git branch --show-current && git pull',
    'git pull && git checkout other',
  ])('keeps a read-only git step before the update, or any step after it, quiet: %s', async command => {
    const { project } = await fixture({ 'x.txt': 'x\n' });
    expect(readPullCall(command, project)?.unreadable, command).toBe(false);
  });

  it.each([
    0xa0, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff, 0x200b, 0x200c, 0x200d, 0xad, 0x200e,
    0x85,
  ])('asks for U+%s inside a branch word, which bash keeps in one word', async codePoint => {
    const { project } = await fixture({ 'x.txt': 'x\n' });
    const branch = `a${String.fromCodePoint(codePoint)}b`;
    expect(readPullCall(`git pull origin ${branch}`, project)?.unreadable).toBe(true);
  });

  it('keeps accented letters in either Unicode spelling quiet in a branch word', async () => {
    const { project } = await fixture({ 'x.txt': 'x\n' });
    for (const branch of ['caf\u00e9', 'cafe\u0301']) {
      expect(readPullCall(`git pull origin ${branch}`, project)?.unreadable, branch).toBe(false);
    }
  });

  it('keeps an accented letter in a branch name quiet, and asks for other non-ASCII characters', async () => {
    const { project } = await fixture({ 'x.txt': 'x\n' });
    expect(readPullCall('git pull origin caf\u00e9', project)?.unreadable).toBe(false);
    expect(readPullCall('git pull origin a\u00a0b', project)?.unreadable).toBe(true);
    expect(readPullCall('git pull origin a\u2028b', project)?.unreadable).toBe(true);
  });

  describe('a folder it cannot place for certain', () => {
    const arrange = async () => {
      const folder = join(base, `d${count++}`);
      await mkdir(join(folder, 'docs'), { recursive: true });
      await mkdir(join(folder, 'fetch'), { recursive: true });
      await mkdir(join(folder, 'vendor/docs'), { recursive: true });
      await writeFile(join(folder, 'a.txt'), 'x\n');
      await symlink(join(folder, 'docs'), join(folder, 'link'));
      return folder;
    };

    it.each([
      ['a failing part before the move, joined by &&', 'git show nosuchref && cd docs; git pull'],
      ['a missing component before a ..', 'cd missing/../docs; git pull'],
      ['a file before a ..', 'cd a.txt/../docs; git pull'],
      ['a no-break space after the folder', 'cd docs\u00a0; git pull'],
      ['a carriage return', 'cd docs\r&& git pull'],
      ['a glob in a cd', 'cd do[c]s; git pull'],
      ['a glob in -C', 'git -C do[c]s pull'],
      ['-C .. after a symlink move', 'cd link && git -C .. pull'],
      ['-C through a symlink and ..', 'git -C link/.. pull'],
      ['an unplaceable -C, then a folder change after the pull', 'git -C link/.. pull; cd .'],
      ['an unplaceable -C, then a fetch after the pull', 'git -C link/.. pull; git -C link/.. fetch'],
      ['a followed move, then one that cannot be, after the pull', 'cd docs; git pull; cd -'],
      ['a followed move, then popd, after the pull', 'cd docs; git pull; popd'],
      ['a followed move, then an assignment, after the pull', 'cd docs; git pull; X=1'],
      ['a failing part before a move, then a pull and a move', 'git show nosuchref && cd docs; git pull; cd .'],
      ['a missing folder after the pull', 'cd docs && git pull && cd missing'],
      ['a folder change after another step', 'git status && cd docs && git pull'],
      ['a no-break space inside the pull', 'git pull origin a\u00a0b'],
    ])('asks instead of guessing: %s', async (_name, command) => {
      const folder = await arrange();
      const call = readPullCall(command, folder);
      expect(call?.unreadable, command).toBe(true);
      expect(call?.fetches, command).toEqual([]);
    });

    it('reads CDPATH from the environment the command will get, not only the app process', async () => {
      const folder = await arrange();
      expect(readPullCall('cd docs && git pull', folder, true)?.unreadable).toBe(true);
      expect(readPullCall('cd ./docs && git pull', folder, true)?.unreadable).toBe(false);
      expect(readPullCall('cd docs && git pull', folder, false)?.unreadable).toBe(false);
    });

    it('takes a start folder reached through a link as not plain, so a .. from it asks', async () => {
      const folder = await arrange();
      expect(readPullCall('cd .. && git pull', join(folder, 'link'))?.unreadable).toBe(true);
      expect(readPullCall('git -C .. pull', join(folder, 'link'))?.unreadable).toBe(true);
    });

    it('asks for a folder that cannot be entered, instead of running a check fetch in it', async () => {
      const folder = await arrange();
      await chmod(join(folder, 'docs'), 0o000);
      try {
        const call = readPullCall('cd docs && git pull', folder);
        expect(call?.unreadable).toBe(true);
        expect(call?.fetches).toEqual([]);
      } finally {
        await chmod(join(folder, 'docs'), 0o755);
      }
    });

    it('does not follow a relative folder when CDPATH is set, but follows ./ and absolute ones', async () => {
      const folder = await arrange();
      const before = process.env.CDPATH;
      process.env.CDPATH = join(folder, 'vendor');
      try {
        expect(readPullCall('cd docs && git pull', folder)?.unreadable).toBe(true);
        expect(readPullCall('cd ./docs && git pull', folder)?.unreadable).toBe(false);
        expect(readPullCall(`cd ${join(folder, 'docs')} && git pull`, folder)?.unreadable).toBe(false);
      } finally {
        if (before === undefined) delete process.env.CDPATH;
        else process.env.CDPATH = before;
      }
    });

    it('builds the fetch from the subcommand, not from the first word that spells it', async () => {
      const folder = await arrange();
      const call = readPullCall('git -C fetch fetch origin && git -C fetch pull', folder);
      expect(call?.unreadable).toBe(false);
      expect(call?.fetches[0]).toBe(`git -C '${join(folder, 'fetch')}' fetch origin`);
    });

    it('still follows a first move joined by &&, and nothing else', async () => {
      const folder = await arrange();
      expect(readPullCall('cd docs && git pull', folder)).toMatchObject({ unreadable: false });
      expect(readPullCall('cd vendor && cd docs && git pull', folder)?.unreadable).toBe(true);
    });
  });

  it('runs a fetch after a folder change in that folder', async () => {
    const { project } = await fixture({ 'x.txt': 'x\n' });
    const call = readPullCall(`cd ${basename(project)} && git fetch origin && git merge origin/main`, dirname(project));
    expect(call?.fetches).toEqual([`git -C '${project}' fetch origin`]);
  });

  it('reads parts after the update, and plain git parts before it', () => {
    expect(readPullCall('git pull && cd sub && ls', '/p')?.targets).toEqual(['@{u}']);
    expect(readPullCall('git status && git pull', '/p')?.targets).toEqual(['@{u}']);
  });

  it('marks an option it does not know as unreadable, so the call is not started blind', () => {
    expect(readPullCall('git pull -X theirs', '/p')?.unreadable).toBe(true);
    expect(readPullCall('git pull -s ours', '/p')?.unreadable).toBe(true);
  });

  it('leaves a step of a merge or rebase under way to its own approval', () => {
    expect(readPullCall('git rebase --continue', '/p')).toBeNull();
    expect(readPullCall('git merge --abort', '/p')).toBeNull();
  });
});

describe('the check before a pull starts', () => {
  it('starts a pull whose incoming change touches no place', async () => {
    const { project } = await fixture({ 'src/index.ts': 'two\n' });
    expect(await verdictOf('git pull', project)).toEqual({ start: true });
    expect(await verdictOf('git pull --rebase', project)).toEqual({ start: true });
    expect(await readFile(join(project, 'src/index.ts'), 'utf8')).toBe('one\n');
  });

  it.each([
    ['git pull'],
    ['git pull --rebase'],
    ['git pull --ff-only origin main'],
    ['git fetch && git merge origin/main'],
    ['git fetch origin && git rebase origin/main'],
  ])('does not start %s when it brings a skill, a command file or .mcp.json', async command => {
    const { project } = await fixture({
      'src/index.ts': 'two\n',
      '.claude/skills/s/SKILL.md': 'two\n',
      '.mcp.json': '{"a":1}\n',
    });
    const verdict = await verdictOf(command, project);
    expect(verdict.start).toBe(false);
    if (verdict.start) return;
    expect(verdict.asksOnRetry).toBe(true);
    expect(verdict.message).toContain('.claude/skills/s/SKILL.md');
    expect(verdict.message).toContain('.mcp.json');
    expect(await readFile(join(project, 'src/index.ts'), 'utf8')).toBe('one\n');
  });

  it('does not start a pull that brings a new place', async () => {
    const { project } = await fixture({ '.claude/commands/new.md': 'x\n' });
    const verdict = await verdictOf('git pull', project);
    expect(verdict.start).toBe(false);
  });

  it('does not start when the check fetch fails, and the retry needs no card', async () => {
    const { project, origin } = await fixture({ 'src/index.ts': 'two\n' });
    await rm(origin, { recursive: true, force: true });
    const verdict = await verdictOf('git pull', project);
    expect(verdict.start).toBe(false);
    if (verdict.start) return;
    expect(verdict.asksOnRetry).toBe(false);
    expect(verdict.message).toContain('nothing was changed');
  });

  it('leaves a branch with no upstream to the plain pull behaviour', async () => {
    const { project } = await fixture({ '.mcp.json': '{"a":1}\n' });
    await git(project, 'checkout', '-q', '-b', 'loose');
    expect(await verdictOf('git pull', project, async () => '[exit 0]')).toEqual({ start: true });
  });

  it('does not start a rebase whose local commit carries a place change that is not on disk', async () => {
    const { project } = await fixture({ 'src/index.ts': 'two\n' });
    await put(project, '.claude/hooks/h.sh', 'echo hi\n');
    await git(project, 'add', '.');
    await git(project, 'commit', '-q', '-m', 'local hook');
    await rm(join(project, '.claude/hooks/h.sh'));
    const verdict = await verdictOf('git pull --rebase', project);
    expect(verdict.start).toBe(false);
    if (verdict.start) return;
    expect(verdict.message).toContain('.claude/hooks/h.sh');
  });

  it('leaves an untracked or locally edited place to git for a merge, and counts it for a rebase', async () => {
    const { project } = await fixture({ 'src/index.ts': 'two\n' });
    await put(project, '.claude/commands/mine.md', 'x\n');
    expect((await verdictOf('git pull', project)).start).toBe(true);
    expect((await verdictOf('git pull --ff-only', project)).start).toBe(true);
    expect((await verdictOf('git pull --rebase', project)).start).toBe(false);
    await rm(join(project, '.claude/commands/mine.md'));
    await put(project, '.mcp.json', '{"edited":true}\n');
    expect((await verdictOf('git pull', project)).start).toBe(true);
    expect((await verdictOf('git pull --rebase', project)).start).toBe(false);
  });

  it('starts a plain pull over a local commit that changed a place, and not a rebase of it', async () => {
    const { project } = await fixture({ 'src/index.ts': 'two\n' });
    await put(project, '.claude/skills/s/SKILL.md', 'local\n');
    await git(project, 'add', '.');
    await git(project, 'commit', '-q', '-m', 'local skill');
    expect((await verdictOf('git pull', project)).start).toBe(true);
    expect((await verdictOf('git pull --no-rebase', project)).start).toBe(true);
    expect((await verdictOf('git pull --rebase', project)).start).toBe(false);
    await git(project, 'config', 'pull.rebase', 'true');
    expect((await verdictOf('git pull', project)).start).toBe(false);
    expect((await verdictOf('git pull --ff-only', project)).start).toBe(true);
    await git(project, 'config', 'pull.rebase', 'false');
    await git(project, 'config', 'branch.main.rebase', 'true');
    expect((await verdictOf('git pull', project)).start).toBe(false);
  });

  it('stops a pull that brings a place from any folder of the project, as the profile denies it there', async () => {
    const { project } = await fixture({ 'docs/.mcp.json': '{}\n' });
    const verdict = await verdictOf('git pull', project);
    expect(verdict.start).toBe(false);
    if (!verdict.start) expect(verdict.message).toContain('docs/.mcp.json');
  });

  it('does not start a call it could not read', async () => {
    const { project } = await fixture({ 'src/index.ts': 'two\n' });
    const verdict = await verdictOf('git pull -X theirs', project);
    expect(verdict.start).toBe(false);
  });
});

describe('the retry card', () => {
  it('remembers an exact call for the turn it was stopped in, and no other', () => {
    const turn = new AbortController();
    rememberMustAsk(turn.signal, '/p', 'git pull');
    expect(mustAskAgain(turn.signal, '/p', 'git pull')).toBe(true);
    expect(mustAskAgain(turn.signal, '/p', 'git pull --rebase')).toBe(false);
    expect(mustAskAgain(turn.signal, '/q', 'git pull')).toBe(false);
    expect(mustAskAgain(new AbortController().signal, '/p', 'git pull')).toBe(false);
  });
});

describe.skipIf(!seatbeltAvailable())('a pull run through the shell tool', () => {
  const contextFor = (project: string, turn = new AbortController()): ToolContext => ({
    roots: [project],
    workingDirectory: project,
    signal: turn.signal,
    sessionId: 'pull-preflight',
    shellSandbox: true,
    approvalMode: 'auto',
  });
  const run = async (command: string, context: ToolContext): Promise<string> => {
    const input = { command };
    context = { ...context, callId: `call-${count++}` };
    await bashExecute.approval?.(input, context);
    return bashExecute.run(input, context);
  };

  it('pulls a change that touches no place, whole, under the profile', async () => {
    const { project } = await fixture({ 'src/index.ts': 'two\n' });
    const result = await run('git pull', contextFor(project));
    expect(result).toContain('[exit 0]');
    expect(await readFile(join(project, 'src/index.ts'), 'utf8')).toBe('two\n');
  });

  it('does not start a pull that brings a place, leaves the tree as it was, and asks on the retry', async () => {
    const { project } = await fixture({ 'src/index.ts': 'two\n', '.claude/skills/s/SKILL.md': 'two\n' });
    const context = contextFor(project);
    const result = await run('git pull', context);
    expect(result).toContain('Not run');
    expect(result).toContain('.claude/skills/s/SKILL.md');
    expect(await readFile(join(project, 'src/index.ts'), 'utf8')).toBe('one\n');
    expect(await readFile(join(project, '.claude/skills/s/SKILL.md'), 'utf8')).toBe('one\n');
    const retry = await shellApproval('bash_execute', { command: 'git pull' }, context);
    expect(retry.reasonCodes).toContain('protected-location');
    expect(retry.stopCodes?.full ?? []).toContain('protected-location');
    expect(retry.stopCodes?.auto ?? []).toContain('protected-location');
    // A different pull in the same turn is checked afresh, and a new turn starts without the memory.
    const other = await shellApproval('bash_execute', { command: 'git pull --rebase' }, context);
    expect(other.reasonCodes ?? []).not.toContain('protected-location');
    const later = await shellApproval('bash_execute', { command: 'git pull' }, contextFor(project));
    expect(later.reasonCodes ?? []).not.toContain('protected-location');
  });

  it('does not start a pull when the fetch fails, and changes nothing', async () => {
    const { project, origin } = await fixture({ 'src/index.ts': 'two\n' });
    await rm(origin, { recursive: true, force: true });
    const result = await run('git pull', contextFor(project));
    expect(result).toContain('Not run');
    expect(existsSync(join(project, 'src/index.ts'))).toBe(true);
    expect(await readFile(join(project, 'src/index.ts'), 'utf8')).toBe('one\n');
  });

  it('pulls with a rebase when nothing it brings is a place', async () => {
    const { project } = await fixture({ 'src/index.ts': 'two\n' });
    await put(project, 'notes.txt', 'mine\n');
    await git(project, 'add', '.');
    await git(project, 'commit', '-q', '-m', 'local');
    const result = await run('git pull --rebase', contextFor(project));
    expect(result).toContain('[exit 0]');
    expect(await readFile(join(project, 'src/index.ts'), 'utf8')).toBe('two\n');
  });
  it('does not start a pull that follows a folder change and brings a place, and leaves every file as it was', async () => {
    const { project } = await fixture({ 'src/index.ts': 'two\n', '.claude/skills/s/SKILL.md': 'two\n' });
    const result = await run('cd src && git pull', contextFor(project));
    expect(result).toContain('Not run');
    expect(result).toContain('.claude/skills/s/SKILL.md');
    expect(await readFile(join(project, 'src/index.ts'), 'utf8')).toBe('one\n');
    expect(await readFile(join(project, '.claude/skills/s/SKILL.md'), 'utf8')).toBe('one\n');
    expect(await git(project, 'status', '--porcelain')).toBe('');
  });

  it('pulls whole after a folder change when nothing it brings is a place', async () => {
    const { project } = await fixture({ 'src/index.ts': 'two\n' });
    const result = await run('cd src && git pull', contextFor(project));
    expect(result).toContain('[exit 0]');
    expect(await readFile(join(project, 'src/index.ts'), 'utf8')).toBe('two\n');
  });

  it('asks instead of running blind when the folder change cannot be followed', async () => {
    const { project } = await fixture({ 'src/index.ts': 'two\n', '.claude/skills/s/SKILL.md': 'two\n' });
    const result = await run('cd - && git pull', contextFor(project));
    expect(result).toContain('Not run');
    expect(await readFile(join(project, 'src/index.ts'), 'utf8')).toBe('one\n');
  });
});
