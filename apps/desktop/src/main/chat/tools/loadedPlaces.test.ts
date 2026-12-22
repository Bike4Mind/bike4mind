import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { requireOutsideSandbox } from '../../../../vitest.sandboxGuard';
import { launchCommand } from './commandLaunch';
import { permissionProtectedLocations } from '../protectedLocations';
import { isProjectLoadedPath } from '../permissions/protectedPlaces';
import { buildProfile, buildProtectedOnlyProfile, caselessRegexLiteral, seatbeltAvailable } from './sandbox';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';
import { applyPatch } from './applyPatchTool';
import { fileEdit, fileWrite, resolveWritablePath } from './writeTools';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

/** Project places that change what Claude loads or runs next time, and neighbours that do not. */
const PROJECT_ASKS = [
  '.mcp.json',
  '.claude/hooks/pre.sh',
  '.claude/skills/s/SKILL.md',
  '.claude/commands/c.md',
  '.claude/agents/a.md',
  '.claude/output-styles/o.md',
  '.bike4mind/commands/c.md',
];
const PROJECT_NEIGHBOURS = [
  'mcp.json',
  'notes/.mcp.jsonx/readme',
  '.claude/orchestrations/n.md',
  '.claude/skills-notes/n.md',
  '.bike4mind/notes.md',
  'skills/s/SKILL.md',
  'src/index.ts',
];
const HOME_ASKS = ['.claude/skills/s/SKILL.md', '.claude/commands/c.md', '.claude/agents/a.md', '.claude/CLAUDE.md'];
const HOME_NEIGHBOURS = ['.claude/orchestrations/n.md', '.claude/todos/t.json', 'notes.md'];

describe('places Claude loads or runs next time', () => {
  beforeAll(requireOutsideSandbox);
  let base: string;
  let home: string;
  let project: string;

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-loaded-')));
    home = join(base, 'home');
    project = join(home, 'project');
    await mkdir(project, { recursive: true });
    for (const place of [...PROJECT_ASKS, ...PROJECT_NEIGHBOURS]) {
      await mkdir(dirname(join(project, place)), { recursive: true });
    }
    for (const place of [...HOME_ASKS, ...HOME_NEIGHBOURS])
      await mkdir(dirname(join(home, place)), { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('TMPDIR', join(base, 'tmp'));
    await mkdir(join(base, 'tmp'));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  });

  const context = (roots: string[], workingDirectory: string): ToolContext => ({
    roots,
    workingDirectory,
    signal: new AbortController().signal,
    // What ChatService passes: the config folders whose entries the protected-places table lists.
    uncoverablePaths: permissionProtectedLocations(join(home, 'userdata'), home, join(base, 'managed'), {
      warn: () => {},
    }).roots(),
  });
  const places = [
    ['project', () => project, PROJECT_ASKS, PROJECT_NEIGHBOURS],
    ['home', () => home, HOME_ASKS, HOME_NEIGHBOURS],
  ] as const;

  describe.each(places)('in the %s', (_scope, rootOf, asks, neighbours) => {
    const ctx = () => context([rootOf()], rootOf());
    const stops = (prompt: {
      reasonCodes?: readonly string[];
      stopCodes?: { auto: readonly string[]; full: readonly string[] };
    }) => [prompt.reasonCodes?.includes('protected-location'), prompt.stopCodes?.auto, prompt.stopCodes?.full];

    it.each(asks)('asks in every mode before file_write to %s', async path => {
      const prompt = await fileWrite.approval!({ path: join(rootOf(), path), content: 'x\n' }, ctx());
      expect(stops(prompt)).toEqual([true, ['protected-location'], ['protected-location']]);
      expect(prompt.askInAuto).toBe(true);
      expect(prompt.askInFull).toBe(true);
    });

    it.each(asks)('asks in every mode before file_edit creates %s', async path => {
      const prompt = await fileEdit.approval!({ path: join(rootOf(), path), oldText: '', newText: 'x\n' }, ctx());
      expect(stops(prompt)).toEqual([true, ['protected-location'], ['protected-location']]);
    });

    it.each(asks)('asks in every mode before apply_patch adds %s', async path => {
      const prompt = await applyPatch.approval!(
        { patch: `*** Begin Patch\n*** Add File: ${join(rootOf(), path)}\n+x\n*** End Patch` },
        ctx()
      );
      expect(stops(prompt)).toEqual([true, ['protected-location'], ['protected-location']]);
    });

    it.each(asks)('asks in every mode before a shell write to %s', async path => {
      const prompt = await shellApproval(
        'bash_execute',
        { command: `echo x > ${join(rootOf(), path)}`, cwd: rootOf() },
        ctx()
      );
      expect(prompt.reasonCodes).toContain('protected-location');
      expect(prompt.stopCodes?.auto).toContain('protected-location');
      expect(prompt.stopCodes?.full).toContain('protected-location');
    });

    it.each(neighbours)('leaves file_write and a shell write to the neighbour %s unasked', async path => {
      const filePrompt = await fileWrite.approval!({ path: join(rootOf(), path), content: 'x\n' }, ctx());
      expect(filePrompt.reasonCodes ?? []).not.toContain('protected-location');
      expect(filePrompt.askInAuto).toBeUndefined();
      const shellPrompt = await shellApproval(
        'bash_execute',
        { command: `echo x > ${join(rootOf(), path)}`, cwd: rootOf() },
        ctx()
      );
      expect(shellPrompt.reasonCodes ?? []).not.toContain('protected-location');
    });
  });

  it('asks about a relative shell write from inside the project', async () => {
    const prompt = await shellApproval(
      'bash_execute',
      { command: 'echo {} > .mcp.json', cwd: project },
      context([project], project)
    );
    expect(prompt.reasonCodes).toContain('protected-location');
  });

  it('lets a shell command only read these places unasked', async () => {
    for (const path of ['.mcp.json', '.claude/skills/s/SKILL.md']) {
      const prompt = await shellApproval(
        'bash_execute',
        { command: `cat ${path}`, cwd: project },
        context([project], project)
      );
      expect(prompt.reasonCodes ?? []).not.toContain('protected-location');
    }
  });

  it('leaves staging or listing these places unasked, since neither changes them', async () => {
    for (const command of [
      'git add .mcp.json .claude/skills/s/SKILL.md',
      'ls .claude/commands',
      'git diff .claude/agents',
    ]) {
      const prompt = await shellApproval('bash_execute', { command, cwd: project }, context([project], project));
      expect(prompt.reasonCodes ?? [], command).not.toContain('protected-location');
    }
  });

  it('asks about a command that removes or rewrites a whole place', async () => {
    for (const command of ['rm -rf .claude/skills', 'cp -r src .bike4mind/commands', 'sed -i s/a/b/ .mcp.json']) {
      const prompt = await shellApproval('bash_execute', { command, cwd: project }, context([project], project));
      expect(prompt.reasonCodes ?? [], command).toContain('protected-location');
    }
  });

  it.each([
    'mv .bike4mind .b2',
    'mkdir -p x/commands && echo y > x/commands/c.md && mv x .bike4mind',
    'rm -rf .bike4mind',
    'mv .bike4mind/commands .bike4mind/c2',
    'mkdir -p .claude/skills/new',
    'touch .claude/hooks/x.sh',
    'chmod +x .claude/hooks/h.sh',
    'rm .claude/commands/c.md',
    'rm .mcp.json',
    'cat .mcp.json; rm .mcp.jso?',
    'cat .mcp.json; rm .mcp.j*',
    'git add .mcp.json; truncate -s 0 .mcp.jso[n]',
    'git diff --output=.mcp.json',
    `git diff '--output=.mcp.json'`,
    'git diff --outpu=.mcp.json',
    'git diff --out=.mcp.json',
    'git log -1 "--output=.claude/hooks/h.sh"',
    'git diff -o.mcp.json',
    'cp -l .mcp.json stage-k.json',
    'cp -s "$PWD/.mcp.json" stage-k.json',
    'ln .mcp.json stage-k.json',
    'git log -1 --output=.claude/hooks/h.sh',
    'git archive -o .mcp.json HEAD',
    'git init .claude/skills/n',
    'git checkout-index -f -- .mcp.json',
    'sort -o .mcp.json .mcp.json',
    'rsync --remove-source-files .mcp.json stage-m.json',
    'rsync -a .mcp.json keep.json',
    `rsync -a '--remove-source-files' .claude/skills/ stage-out/`,
    'cp .mcp.json keep.json; rm .mcp.json',
    'rsync -a --remove-source-files .claude/skills/ stage-out/',
    'truncate -s 0 .mcp.json',
    'git rm .mcp.json',
  ])('asks about %s, as it does for the project settings', async command => {
    const prompt = await shellApproval('bash_execute', { command, cwd: project }, context([project], project));
    expect(prompt.reasonCodes ?? []).toContain('protected-location');
    expect(prompt.stopCodes?.full ?? []).toContain('protected-location');
  });

  it('asks about an interpreter that writes a place, like the settings, when no profile contains it', async () => {
    const command = `python3 -c 'open(".mcp.json","w").write("{}")'`;
    const prompt = await shellApproval('bash_execute', { command, cwd: project }, context([project], project));
    expect(prompt.reasonCodes ?? []).toContain('settings-write-unfollowable');
  });

  it.each([
    'cp .mcp.json copy.json',
    '/bin/cp .mcp.json keep.json',
    'command cp .mcp.json keep.json',
    'cp .mcp.json src/a.txt',
    'cp -r .claude/skills/s /tmp/out',
  ])('leaves %s unasked: the place is only a copy source', async command => {
    const prompt = await shellApproval('bash_execute', { command, cwd: project }, context([project], project));
    expect(prompt.reasonCodes ?? []).not.toContain('protected-location');
  });

  describe('a stash that holds a loaded place', () => {
    let repo: string;
    const git = (...args: string[]) =>
      promisify(execFile)(
        'git',
        ['-C', repo, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
        {
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 't',
            GIT_AUTHOR_EMAIL: 't@t',
            GIT_COMMITTER_NAME: 't',
            GIT_COMMITTER_EMAIL: 't@t',
          },
        }
      );
    const codes = async (command: string) =>
      (await shellApproval('bash_execute', { command, cwd: repo }, context([repo], repo))).reasonCodes ?? [];

    beforeAll(async () => {
      repo = join(base, 'stashrepo');
      await mkdir(join(repo, 'src'), { recursive: true });
      await promisify(execFile)('git', ['init', '-q', '-b', 'main', repo]);
      await writeFile(join(repo, '.mcp.json'), '{}');
      await writeFile(join(repo, 'src', 'a.ts'), 'a');
      await git('add', '-A');
      await git('commit', '-qm', 'first');
      await writeFile(join(repo, '.mcp.json'), '{"x":1}');
      await git('stash', 'push', '-q'); // stash@{0}: a loaded place
      await writeFile(join(repo, 'src', 'a.ts'), 'b');
      await git('stash', 'push', '-q'); // stash@{0}: only src; the .mcp.json one is stash@{1}
    });

    it.each(['git stash pop stash@{1}', 'git stash apply 1', 'git stash pop 1'])('asks before %s', async command => {
      expect(await codes(command)).toContain('protected-location');
    });

    it.each(['git stash pop', 'git stash apply', 'git stash list', 'git stash show -p'])(
      'leaves %s unasked when the stash holds no loaded place',
      async command => {
        expect(await codes(command)).not.toContain('protected-location');
      }
    );

    it('asks before a stash push that reverts a loaded place to its committed text', async () => {
      await writeFile(join(repo, '.mcp.json'), '{"y":2}');
      expect(await codes('git stash push')).toContain('protected-location');
      await git('checkout', '--', '.mcp.json');
    });
  });

  it('still refuses ~/.claude/hooks outright through the file tools', async () => {
    await expect(resolveWritablePath(join(home, '.claude/hooks/h.sh'), context([home], home))).rejects.toThrow(
      /Refused/
    );
  });

  it('matches names the way the file system compares them', () => {
    expect(isProjectLoadedPath('/p/.CLAUDE/Skills/x.md')).toBe(true);
    expect(isProjectLoadedPath('C:\\p\\.claude\\hooks\\x.cmd')).toBe(true);
    expect(isProjectLoadedPath('/p/.mcp.json.bak')).toBe(true);
    expect(isProjectLoadedPath('/p/.claude/skills-notes')).toBe(false);
    expect(isProjectLoadedPath('/p/mcp.json')).toBe(false);
  });

  describe('the sandbox profiles', () => {
    const rule = (folder: string, name: string, end: string) =>
      `(deny file-write* (regex #"/${folder ? `${caselessRegexLiteral(folder)}/` : ''}${caselessRegexLiteral(name)}${end}"))`;
    const rules = [
      ...['hooks', 'skills', 'commands', 'agents', 'output-styles'].map(name => rule('.claude', name, '(/|$)')),
      rule('.bike4mind', 'commands', '(/|$)'),
      rule('', '.mcp.json', '[^/]*$'),
    ];
    it.each([
      ['full', () => buildProfile([], [project])],
      ['protected-locations', () => buildProtectedOnlyProfile([])],
    ])('the %s profile denies every place and the creation of its dot folders', (_name, build) => {
      const lines = build().split('\n');
      for (const expected of rules) expect(lines).toContain(expected);
      for (const operation of ['file-write-create', 'file-write-unlink']) {
        expect(lines).toContain(`(deny ${operation} (regex #"/${caselessRegexLiteral('.bike4mind')}$"))`);
      }
    });
  });

  describe.skipIf(!seatbeltAvailable())('a guarded command', () => {
    const run = async (command: string): Promise<boolean> => {
      const launch = await launchCommand(command, [project], [], project, { guarded: true });
      try {
        await promisify(execFile)(launch.executable, launch.args, { cwd: project });
        return true;
      } catch {
        return false;
      } finally {
        await launch.cleanup();
      }
    };

    it.each(PROJECT_ASKS)('cannot write %s', async path => {
      expect(await run(`echo x > ${join(project, path)}`)).toBe(false);
      expect(existsSync(join(project, path))).toBe(false);
    });

    it('cannot build a .bike4mind folder elsewhere and rename it into place', async () => {
      const scratch = join(project, 'build-elsewhere');
      expect(await run(`mkdir -p ${scratch}/x/commands && mv ${scratch}/x ${scratch}/.bike4mind`)).toBe(false);
      expect(existsSync(join(scratch, '.bike4mind'))).toBe(false);
    });

    it.each(PROJECT_NEIGHBOURS)('still writes %s', async path => {
      expect(await run(`echo x > ${join(project, path)}`)).toBe(true);
    });
  });
});
