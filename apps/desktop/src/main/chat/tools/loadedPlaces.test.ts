import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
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
import type { ApprovalPrompt, ToolContext } from './types';
import { applyPatch } from './applyPatchTool';
import { decideCall } from '../permissions/decideCall';
import type { PermissionSubject } from '../permissions/rules';
import type { ApprovalGate } from './ApprovalGate';
import { fileEdit, fileWrite, resolveWritablePath } from './writeTools';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

/** Project places that change what Claude loads or runs next time, and neighbours that do not. */
const PROJECT_ASKS = [
  '.mcp.json',
  'docs/.mcp.json',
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

    it('lets "Allow in this chat" on a protected skill cover later edits to that file only', async () => {
      const edit = (path: string, newText: string) =>
        fileEdit.approval!({ path: join(rootOf(), path), oldText: '', newText }, ctx());
      const first = await edit(asks[0] === '.mcp.json' ? '.claude/skills/s/SKILL.md' : asks[0], 'one\n');
      const second = await edit(asks[0] === '.mcp.json' ? '.claude/skills/s/SKILL.md' : asks[0], 'two\n');
      const sibling = await edit(
        `${dirname(asks[0] === '.mcp.json' ? '.claude/skills/s/SKILL.md' : asks[0])}/other.md`,
        'one\n'
      );
      expect(first.alwaysCovers).toMatch(/^changes to /);
      expect(second.chatKey).toBe(first.chatKey);
      expect(sibling.chatKey).not.toBe(first.chatKey);
      // The chat's answer to the first card: the gate holds it under the prompt's chat key.
      const given = new Set([first.chatKey]);
      const gate = {
        isStanding: (_session: string, key: string) => (given.has(key) ? { answer: 'allow' } : null),
        allowedPatterns: () => [],
        coversCommands: () => false,
        coversShape: () => false,
        uncoveredDirectories: () => [],
      } as unknown as ApprovalGate;
      const decide = (prompt: ApprovalPrompt, withGate: ApprovalGate | undefined) =>
        decideCall({
          name: 'file_edit',
          prompt,
          subject: { tool: 'file_edit' } as unknown as PermissionSubject,
          rules: undefined,
          command: undefined,
          mode: 'auto',
          looping: false,
          gate: withGate,
          sessionId: 's',
        }).decision.verdict;
      expect(decide(second, gate)).toBe('allow');
      expect(decide(sibling, gate)).toBe('ask');
      // "Apply this change" records nothing: the same call asks again.
      expect(decide(second, undefined)).toBe('ask');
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
    'cat .mcp.json; cd .claude/commands && rm c.md',
    'cat .mcp.json; f=.mcp; rm $f.json',
    'ls .claude/skills; cd .claude/commands && rm c.md',
    'node .claude/skills/s/run.mjs; cd .claude/commands && rm c.md',
    "sed -i 's/.*/    x/' .claude/skills/s/SKILL.md",
    "sed -i 's/.*/    x/' .mcp.json",
    "sed -i '3s/.*/  x/' .claude/hooks/h.sh",
    "sed -i 's/.*/\tx/' .claude/commands/c.md",
    'rm .*',
    'rm ".mcp.js"*',
    "rm $'a\\'b' .mcp*",
    'rm $"a" .mcp*',
    `rm "$(echo '"')" .mcp* "$(echo '"')"`,
    `rm "$(echo "'")" .mcp* "$(echo "'")"`,
    "rm $(echo x # ' \n) .mcp* $(echo y # ' \n)",
    "rm `echo x # ' \n` .mcp* `echo y # ' \n`",
    `rm <(echo '"') .mcp* <(echo '"')`,
    "rm <(echo a # it's\n) .mcp* <(echo b # it's\n)",
    `rm >(echo '"') .mcp* >(echo '"')`,
    'sed -i "s/ .* / $(date +%s) /" .claude/skills/s/SKILL.md',
    'sed -i "s/ .* / $(date +%s) /" src/a.ts',
    "perl -pi -e 's/a/    b/' .claude/agents/a.md",
  ])('asks about %s, as it does for the project settings', async command => {
    const prompt = await shellApproval('bash_execute', { command, cwd: project }, context([project], project));
    expect(prompt.reasonCodes ?? []).toContain('protected-location');
    expect(prompt.stopCodes?.full ?? []).toContain('protected-location');
  });

  it.each([
    'node .claude/skills/s/run.mjs',
    'bash .claude/skills/s/run.sh',
    'python3 .claude/skills/s/run.py',
    'sh .claude/hooks/h.sh arg',
    'git add .claude/skills && pnpm test',
    'cat .mcp.json; npm test',
    'git add .mcp.json && git commit -m x && pnpm test',
  ])('leaves %s unasked: the place is only read, staged or run as a script', async command => {
    const prompt = await shellApproval('bash_execute', { command, cwd: project }, context([project], project));
    expect(prompt.reasonCodes ?? [], command).not.toContain('protected-location');
  });

  it.each([
    "sed -i '3s/.*/    x/' src/a.ts",
    "sed -i '3s/.*/  x/' src/a.ts",
    "sed -i '3s/.*/\tx/' src/a.ts",
    "sed -i 's/a/b    c/' src/a.ts",
    "sed -i 's/.*/a  b   c/' src/a.ts",
    "perl -pi -e 's/.*/    x/' src/a.ts",
    'awk \'{print "    " $0}\' src/a.ts',
    "echo '    x   y' > src/b.txt",
    "grep -rn '.*   x' src",
    "rm 'a  .*  b'",
    "for f in src/*.ts; do sed -i 's/a .* b/c/' $f; done",
    'diff <(sort a) <(sort b) > src/out.txt',
    'sed -i "3s/.*/    $NAME/" src/a.ts',
    'sed -i "3s/.*/    ${NAME}/" src/a.ts',
    "sed -i '$ s/.*/    x/' src/a.ts",
  ])('leaves %s unasked: a quoted pattern with spaces is not a wildcard', async command => {
    const prompt = await shellApproval('bash_execute', { command, cwd: project }, context([project], project));
    expect(prompt.reasonCodes ?? [], command).not.toContain('protected-location');
  });

  it.each([
    `node -e 'x' .mcp.json`,
    'node x.js .mcp.json',
    'bash .claude/hooks/h.sh > .mcp.json',
    'python3 .claude/skills/s/run.py --out .mcp.json',
    'node .claude/skills/s/run.mjs .mcp.json',
    'cat .mcp.json; rm .claude/commands/c.md',
  ])('still asks about %s, where a part other than a script run names a place', async command => {
    const prompt = await shellApproval('bash_execute', { command, cwd: project }, context([project], project));
    expect(prompt.reasonCodes ?? [], command).toContain('protected-location');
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

    describe('git writing place content the chat made itself', () => {
      const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
      const inRepo = async (...args: string[]): Promise<void> => {
        await promisify(execFile)('git', [...identity, ...args], { cwd: gitProject });
      };
      let gitProject = '';
      beforeAll(async () => {
        gitProject = join(project, 'git-made');
        await mkdir(join(gitProject, '.claude/skills/s'), { recursive: true });
        await promisify(execFile)('git', ['init', '-q', gitProject]);
        await writeFile(join(gitProject, '.claude/skills/s/SKILL.md'), 'one\n');
        await writeFile(join(gitProject, '.mcp.json'), '{}\n');
        await inRepo('add', '.');
        await inRepo('commit', '-q', '-m', 'first');
      });
      const runIn = async (command: string, guarded = true): Promise<boolean> => {
        const launch = await launchCommand(command, [project], [], gitProject, { guarded });
        try {
          await promisify(execFile)(launch.executable, launch.args, { cwd: gitProject });
          return true;
        } catch {
          return false;
        } finally {
          await launch.cleanup();
        }
      };

      it('cannot apply a patch that adds a place', async () => {
        const patch = join(project, 'p.patch');
        await writeFile(patch, '--- /dev/null\n+++ b/.claude/commands/new.md\n@@ -0,0 +1 @@\n+x\n');
        await runIn(`git apply ${patch}`);
        expect(existsSync(join(gitProject, '.claude/commands/new.md'))).toBe(false);
        // The same command without the profile writes it, so the absence above is the profile's doing.
        expect(await runIn(`git apply ${patch}`, false)).toBe(true);
        expect(existsSync(join(gitProject, '.claude/commands/new.md'))).toBe(true);
        await rm(join(gitProject, '.claude/commands'), { recursive: true });
      });

      it('cannot restore a place deleted from the work tree, by reset --hard or checkout', async () => {
        await rm(join(gitProject, '.mcp.json'));
        expect(await runIn('git reset --hard')).toBe(false);
        expect(await runIn('git checkout .')).toBe(false);
        expect(existsSync(join(gitProject, '.mcp.json'))).toBe(false);
        expect(await runIn('git reset --hard', false)).toBe(true);
        expect(existsSync(join(gitProject, '.mcp.json'))).toBe(true);
      });
    });

    it('cannot pop a stash that holds a place', async () => {
      const gitProject = join(project, 'git-made');
      const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
      await writeFile(join(gitProject, '.mcp.json'), '{"stashed":1}\n');
      await promisify(execFile)('git', [...identity, 'stash', 'push', '-q'], { cwd: gitProject });
      const launch = await launchCommand('git stash pop', [project], [], gitProject, { guarded: true });
      await promisify(execFile)(launch.executable, launch.args, { cwd: gitProject }).catch(() => undefined);
      await launch.cleanup();
      expect(await readFile(join(gitProject, '.mcp.json'), 'utf8')).toBe('{}\n');
      await promisify(execFile)('git', [...identity, 'stash', 'drop', '-q'], { cwd: gitProject });
    });

    it.each(PROJECT_NEIGHBOURS)('still writes %s', async path => {
      expect(await run(`echo x > ${join(project, path)}`)).toBe(true);
    });
  });
});
