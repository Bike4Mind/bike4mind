import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatApprovalMode } from '@shared/chat';
import { decideCall } from '../permissions/decideCall';
import { resolveSubject } from '../permissions/resolveSubject';
import { compileRule, parseRule, PermissionRuleSet, type CompiledRule } from '../permissions/rules';
import { permissionSubject } from '../permissions/subject';
import type { ApprovalGate } from './ApprovalGate';
import { recordSessionTreeWrite, recordSessionWrite, shellCommandRan } from './sessionScripts';
import { shellApproval } from './shellTools';
import type { ApprovalPrompt, ToolContext } from './types';

// The approval decision never runs sandbox-exec, so each profile is reached on every platform with the check faked.
const host = vi.hoisted(() => ({ sandboxAvailable: true }));
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => host.sandboxAvailable,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

/** `full` is the sandbox; `guard` the sandbox setting off on macOS; `none` no profile. */
type Profile = 'full' | 'guard' | 'none';

/** The fixture repositories, each with its own chat. */
type Fixture =
  | 'none'
  | 'kept'
  | 'written'
  | 'shell'
  | 'custom'
  | 'default'
  | 'own'
  | 'words'
  | 'included'
  | 'configTool'
  | 'hooksPath'
  | 'email'
  | 'remote'
  | 'rules'
  | 'applied'
  | 'defaultHook'
  | 'symlinked'
  | 'worktree'
  | 'absolute'
  | 'home'
  | 'broken'
  | 'overflow'
  | 'tree'
  | 'archive'
  | 'submodule'
  | 'submoduleBroken'
  | 'worktreeBroken'
  | 'sequence';

const STOP = 'git-session-program';
const SENTENCE = 'Runs git outside the sandbox with a program this session set up (hooks or git settings).';

const NETWORK_CALLS = [
  'git pull',
  'git fetch',
  'git push',
  'git submodule update --init',
  'gh pr checkout 1',
  'gh repo sync',
  'gh pr create --fill',
];

let base: string;
let home: string;
const repos = {} as Record<Fixture, string>;

const sessionOf = (fixture: Fixture): string => `session-hooks-${fixture}`;
const session = (fixture: Fixture): ToolContext => ({ sessionId: sessionOf(fixture) }) as ToolContext;

const contextFor = (fixture: Fixture, profile: Profile): ToolContext => {
  host.sandboxAvailable = profile !== 'none';
  return {
    roots: [repos[fixture]],
    workingDirectory: repos[fixture],
    signal: new AbortController().signal,
    sessionId: sessionOf(fixture),
    ...(profile === 'full' ? { shellSandbox: true } : {}),
  };
};

async function repository(fixture: Fixture, hooksPath?: string): Promise<string> {
  const path = join(base, fixture);
  await mkdir(path, { recursive: true });
  execFileSync('git', ['init', '-q', path]);
  if (hooksPath) execFileSync('git', ['-C', path, 'config', 'core.hooksPath', hooksPath]);
  repos[fixture] = path;
  return path;
}

async function hook(path: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
}

/** The call as the chat loop sees it: its approval, which records the writes it makes. Nothing is run. */
const ran = (fixture: Fixture, command: string): Promise<ApprovalPrompt> =>
  shellApproval('bash_execute', { command }, contextFor(fixture, 'full'));

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-session-hooks-')));
  home = join(base, 'home');
  await mkdir(home, { recursive: true });
  vi.stubEnv('HOME', home);

  const none = await repository('none');
  await recordSessionWrite(session('none'), join(none, 'notes.txt'));

  const kept = await repository('kept', '.husky');
  await hook(join(kept, '.husky', 'pre-push'));
  await recordSessionWrite(session('kept'), join(kept, 'notes.txt'));

  const written = await repository('written', '.husky');
  await hook(join(written, '.husky', 'pre-push'));
  await recordSessionWrite(session('written'), join(written, '.husky', 'pre-push'));

  const shell = await repository('shell', '.husky');
  await hook(join(shell, '.husky', 'pre-push'));
  await ran('shell', "printf '#!/bin/sh\\nexit 0\\n' > .husky/pre-push");

  const custom = await repository('custom', 'tools/githooks');
  await hook(join(custom, 'tools', 'githooks', 'pre-push'));
  await recordSessionWrite(session('custom'), join(custom, 'tools', 'githooks', 'pre-push'));

  const own = await repository('own');
  await writeFile(join(own, 'changes.patch'), '');
  await recordSessionWrite(session('own'), join(own, 'notes.txt'));

  const words = await repository('words');
  await recordSessionWrite(session('words'), join(words, 'notes.txt'));

  // A project file the repository's config already includes, which the session then writes.
  const included = await repository('included');
  execFileSync('git', ['-C', included, 'config', 'include.path', '../project.gitconfig']);
  await writeFile(join(included, 'project.gitconfig'), '[core]\n\tpager = ./pager.sh\n');
  await recordSessionWrite(session('included'), join(included, 'project.gitconfig'));

  // `.git/config` written through the file tools.
  const configTool = await repository('configTool');
  await writeFile(
    join(configTool, '.git', 'config'),
    '[core]\n\trepositoryformatversion = 0\n\tsshCommand = ./ssh.sh\n'
  );
  await recordSessionWrite(session('configTool'), join(configTool, '.git', 'config'));

  // core.hooksPath pointed by the session at a folder that was already there.
  const hooksPath = await repository('hooksPath');
  await hook(join(hooksPath, 'tools', 'hooks', 'pre-push'));
  await ran('hooksPath', 'git config core.hooksPath tools/hooks');
  execFileSync('git', ['-C', hooksPath, 'config', 'core.hooksPath', 'tools/hooks']);

  // git's own config writes in a repository whose config already runs a program from before the session.
  for (const fixture of ['email', 'remote', 'rules'] as const) {
    const path = await repository(fixture, '.husky');
    await hook(join(path, '.husky', 'pre-push'));
  }
  await ran('email', 'git config user.email t@example.com');
  execFileSync('git', ['-C', repos.email, 'config', 'user.email', 't@example.com']);
  await ran('remote', 'git remote add origin https://example.com/r.git');
  execFileSync('git', ['-C', repos.remote, 'remote', 'add', 'origin', 'https://example.com/r.git']);
  await ran('remote', 'git pull origin main');
  await recordSessionWrite(session('rules'), join(repos.rules, '.husky', 'pre-push'));

  const applied = await repository('applied', '.husky');
  await hook(join(applied, '.husky', 'pre-push'));
  await writeFile(join(applied, 'changes.patch'), '');
  await recordSessionWrite(session('applied'), join(applied, 'notes.txt'));

  const defaultHook = await repository('defaultHook');
  await hook(join(defaultHook, '.git', 'hooks', 'pre-push'));
  await recordSessionWrite(session('defaultHook'), join(defaultHook, '.git', 'hooks', 'pre-push'));

  const symlinked = await repository('symlinked', 'hooks-link');
  await hook(join(symlinked, 'real-hooks', 'pre-push'));
  await symlink(join(symlinked, 'real-hooks'), join(symlinked, 'hooks-link'));
  await recordSessionWrite(session('symlinked'), join(symlinked, 'real-hooks', 'pre-push'));

  // A linked worktree runs the hooks in the main repository's common git dir.
  const main = await repository('worktree');
  execFileSync('git', ['-C', main, 'commit', '-q', '--allow-empty', '-m', 'init'], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
  const linked = join(base, 'worktree-linked');
  execFileSync('git', ['-C', main, 'worktree', 'add', '-q', linked]);
  await hook(join(main, '.git', 'hooks', 'pre-push'));
  await recordSessionWrite(session('worktree'), join(main, '.git', 'hooks', 'pre-push'));
  repos.worktree = linked;

  const absoluteHooks = join(base, 'shared-hooks');
  await repository('absolute', absoluteHooks);
  await hook(join(absoluteHooks, 'pre-push'));
  await recordSessionWrite(session('absolute'), join(absoluteHooks, 'pre-push'));

  await repository('home', '~/githooks');
  await hook(join(home, 'githooks', 'pre-push'));
  await recordSessionWrite(session('home'), join(home, 'githooks', 'pre-push'));

  // A config git cannot read, written by the session.
  const broken = await repository('broken');
  await writeFile(join(broken, '.git', 'config'), '[core\n\tbare = false\n');
  await recordSessionWrite(session('broken'), join(broken, '.git', 'config'));

  // A hook written before the record forgot writes; no config setting runs a program, so only the hook counts.
  const overflow = await repository('overflow');
  await hook(join(overflow, '.git', 'hooks', 'pre-push'));
  await recordSessionWrite(session('overflow'), join(overflow, '.git', 'hooks', 'pre-push'));
  for (let index = 0; index <= 200; index++) {
    await recordSessionWrite(session('overflow'), join(overflow, `generated-${index}.txt`));
  }

  // A folder copied over the repository root, which holds its hooks folder; no config setting runs a program.
  const tree = await repository('tree');
  await hook(join(tree, '.git', 'hooks', 'pre-push'));
  await recordSessionTreeWrite(session('tree'), tree);

  // An archive unpacked over the repository root, whose entries no scan can list beforehand.
  const archive = await repository('archive');
  await hook(join(archive, '.git', 'hooks', 'pre-push'));
  await ran('archive', 'tar -xf ../hooks.tar');

  // A submodule's .git is a file naming its git dir inside the superproject, where its hooks live.
  const superproject = await repository('submodule');
  const submodule = join(superproject, 'sub');
  await mkdir(join(superproject, '.git', 'modules'), { recursive: true });
  execFileSync('git', ['init', '-q', '--separate-git-dir', join(superproject, '.git', 'modules', 'sub'), submodule]);
  await hook(join(superproject, '.git', 'modules', 'sub', 'hooks', 'pre-push'));
  await recordSessionWrite(session('submodule'), join(superproject, '.git', 'modules', 'sub', 'hooks', 'pre-push'));
  repos.submodule = submodule;

  // A submodule whose config git cannot read, so its git dir is found from disk; the session wrote inside it.
  const brokenSuper = await repository('submoduleBroken');
  const brokenSub = join(brokenSuper, 'sub');
  const brokenGitDir = join(brokenSuper, '.git', 'modules', 'sub');
  await mkdir(join(brokenSuper, '.git', 'modules'), { recursive: true });
  execFileSync('git', ['init', '-q', '--separate-git-dir', brokenGitDir, brokenSub]);
  await writeFile(join(brokenGitDir, 'config'), '[core\n\tbare = false\n');
  await writeFile(join(brokenGitDir, 'info', 'exclude'), 'dist\n');
  await recordSessionWrite(session('submoduleBroken'), join(brokenGitDir, 'info', 'exclude'));
  repos.submoduleBroken = brokenSub;

  // A linked worktree whose shared config git cannot read; the session wrote in the common git dir.
  const brokenMain = await repository('worktreeBroken');
  execFileSync('git', ['-C', brokenMain, 'commit', '-q', '--allow-empty', '-m', 'init'], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
  const brokenLinked = join(base, 'worktree-broken-linked');
  execFileSync('git', ['-C', brokenMain, 'worktree', 'add', '-q', brokenLinked]);
  await writeFile(join(brokenMain, '.git', 'config'), '[core\n\tbare = false\n');
  await writeFile(join(brokenMain, '.git', 'info', 'exclude'), 'dist\n');
  await recordSessionWrite(session('worktreeBroken'), join(brokenMain, '.git', 'info', 'exclude'));
  repos.worktreeBroken = brokenLinked;

  const sequence = await repository('sequence', '.husky');
  await hook(join(sequence, '.husky', 'pre-push'));
  await recordSessionWrite(session('sequence'), join(sequence, '.husky', 'pre-push'));

  const defaults = await repository('default');
  await hook(join(defaults, '.git', 'hooks', 'post-merge'));
  await recordSessionWrite(session('default'), join(defaults, 'notes.txt'));
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});
afterEach(() => {
  host.sandboxAvailable = true;
});

const ruleSet = (texts: readonly string[]): PermissionRuleSet => {
  const compiled: CompiledRule[] = [];
  for (const text of texts) {
    const parsed = parseRule(text, { native: true });
    if (!parsed.ok) throw new Error(parsed.reason);
    const rule = compileRule(parsed.rule, 'allow', { id: 'test', label: 'Test' }, { home, root: base, cwd: base });
    if (rule) compiled.push(rule);
  }
  return new PermissionRuleSet(compiled, () => []);
};

/** A chat that answered "Allow in this chat" for exactly the call keyed `answered`, and nothing else. */
/** A chat that answered "Allow commands like this" for every command of the call, and gave no exact answer. */
const patternGate = {
  // Allowed over every reason the card gave for the command.
  allowedPatterns: () => [{ pattern: 'git pull', askedOver: { has: () => true } }],
  isStanding: () => null,
  coversCommands: () => true,
  coversShape: () => false,
  uncoveredDirectories: (_: string, directories: readonly string[]) => [...directories],
} as unknown as ApprovalGate;

const standingGate = (answered: string): ApprovalGate =>
  ({
    allowedPatterns: () => [],
    isStanding: (_session: string, key: string) => (key === answered ? {} : null),
    coversCommands: () => false,
    coversShape: () => false,
    uncoveredDirectories: (_: string, directories: readonly string[]) => [...directories],
  }) as unknown as ApprovalGate;

async function decided(
  command: string,
  fixture: Fixture,
  profile: Profile,
  mode: ChatApprovalMode,
  answers: { rules?: readonly string[]; standing?: string; pattern?: true } = {}
): Promise<{ verdict: string; codes: readonly string[]; prompt: ApprovalPrompt }> {
  const context = contextFor(fixture, profile);
  const prompt = await shellApproval('bash_execute', { command }, context);
  const subject = await resolveSubject(
    permissionSubject({ name: 'bash_execute', input: { command } }, prompt, context)
  );
  const { decision } = decideCall({
    name: 'bash_execute',
    prompt,
    subject,
    rules: answers.rules ? ruleSet(answers.rules) : undefined,
    command,
    mode,
    looping: false,
    ...(answers.standing ? { gate: standingGate(answers.standing) } : answers.pattern ? { gate: patternGate } : {}),
    sessionId: sessionOf(fixture),
  });
  return { verdict: decision.verdict, codes: prompt.reasonCodes ?? [], prompt };
}

/** Asks in Approve for me with the session git-program reason, and runs in Full access. */
async function expectAsksOutside(command: string, fixture: Fixture, profile: Profile): Promise<void> {
  const auto = await decided(command, fixture, profile, 'auto');
  expect(auto.prompt.stopCodes?.auto, `${command} ${profile}`).toContain(STOP);
  expect(auto.prompt.reasons).toContain(SENTENCE);
  expect(auto.verdict, `${command} ${profile}`).toBe('ask');
  const full = await decided(command, fixture, profile, 'full');
  expect(full.prompt.stopCodes?.full ?? []).not.toContain(STOP);
  expect(full.verdict, `${command} ${profile} in Full access`).toBe('allow');
}

describe('git over hooks this session wrote, outside the full sandbox', () => {
  describe.each(['written', 'shell', 'custom'] as const)(
    'in a repository whose hooks the session wrote (%s)',
    fixture => {
      it.each(NETWORK_CALLS)('asks in Approve for me and runs in Full access for %s', command =>
        expectAsksOutside(command, fixture, 'full')
      );
    }
  );

  describe.each(['none', 'kept', 'default'] as const)(
    'in a repository whose hooks the session did not write (%s)',
    fixture => {
      it.each(NETWORK_CALLS)('raises no session git-program reason for %s', async command => {
        const auto = await decided(command, fixture, 'full', 'auto');
        expect(auto.codes).not.toContain(STOP);
        expect(auto.verdict).toBe('allow');
      });
    }
  );

  it.each(['git commit -m x', 'git status'])('names the hooks but runs %s inside the full sandbox', async command => {
    const auto = await decided(command, 'written', 'full', 'auto');
    expect(auto.codes).toContain('git-hooks-changed');
    expect(auto.codes).not.toContain(STOP);
    expect(auto.prompt.reasons).toContain(
      'Runs git in a repository whose .git or .husky folder was changed in this session.'
    );
    expect(auto.verdict).toBe('allow');
  });

  describe.each(['guard', 'none'] as const)('with the sandbox not offered (%s)', profile => {
    it.each(['git commit -m x', 'git status'])('asks in Approve for me for %s', command =>
      expectAsksOutside(command, 'written', profile)
    );
  });

  it.each(['gh pr view 1', 'gh api repos/o/r'])('raises no reason for %s, which runs no local git', async command => {
    expect((await decided(command, 'written', 'full', 'auto')).codes).not.toContain(STOP);
  });

  it('runs git config user.email, whose own write lands outside any hooks folder', async () => {
    for (const profile of ['guard', 'none'] as const) {
      const auto = await decided('git config user.email t@example.com', 'own', profile, 'auto');
      expect(auto.codes, profile).not.toContain(STOP);
      expect(auto.verdict, profile).toBe('allow');
    }
  });

  it('asks for git apply, which may rewrite a hooks folder, and for git after it', async () => {
    await expectAsksOutside('git apply changes.patch', 'applied', 'guard');
    await expectAsksOutside('git push', 'applied', 'full');
  });

  it.each([
    ['defaultHook', 'a hook in the default .git/hooks'],
    ['symlinked', 'a hooks folder reached through a symlink'],
    ['worktree', 'a linked worktree, whose hooks are in the common git dir'],
    ['absolute', 'an absolute core.hooksPath'],
    ['home', 'a ~ core.hooksPath'],
    ['broken', 'a config git cannot read, which the session wrote'],
    ['overflow', 'a hook written before the record forgot writes'],
    ['tree', 'a folder copied over the repository root'],
    ['archive', 'an archive unpacked over the repository root'],
    ['submodule', 'a submodule, whose hooks are in the superproject git dir'],
    ['submoduleBroken', 'a submodule git cannot read, whose git dir the session wrote in'],
    ['worktreeBroken', 'a linked worktree git cannot read, whose common git dir the session wrote in'],
  ] as const)('asks for git push with %s (%s)', (fixture, _about) => expectAsksOutside('git push', fixture, 'full'));

  it('keeps asking after runs inside the full sandbox and runs answered once', async () => {
    const commit = await decided('git commit -m x', 'sequence', 'full', 'auto');
    expect(commit.verdict).toBe('allow');
    shellCommandRan({ ...session('sequence'), approvedKey: commit.prompt.key } as ToolContext);
    await expectAsksOutside('git push', 'sequence', 'full');
    const status = await decided('git status', 'sequence', 'guard', 'auto');
    expect(status.verdict).toBe('ask');
    shellCommandRan({ ...session('sequence'), approvedKey: status.prompt.key } as ToolContext);
    await expectAsksOutside('git push', 'sequence', 'full');
  });

  it('lets an exact answer cover the call until a hook is rewritten', async () => {
    const unanswered = await decided('git pull', 'custom', 'full', 'auto');
    expect(unanswered.verdict).toBe('ask');
    const answer = unanswered.prompt.chatKey ?? unanswered.prompt.key;
    const answered = await decided('git pull', 'custom', 'full', 'auto', { standing: answer });
    expect(answered.verdict).toBe('allow');
    await recordSessionWrite(session('custom'), join(repos.custom, 'tools', 'githooks', 'pre-push'));
    const rewritten = await decided('git pull', 'custom', 'full', 'auto', { standing: answer });
    expect(rewritten.codes).toContain(STOP);
    expect(rewritten.verdict).toBe('ask');
  });

  it('is not covered by a pattern answer for its commands', async () => {
    for (const mode of ['ask', 'auto'] as const) {
      const decision = await decided('git pull', 'rules', 'full', mode, { pattern: true });
      expect(decision.codes, mode).toContain(STOP);
      expect(decision.verdict, mode).toBe('ask');
    }
    // The same answer covers the call where the session set nothing up.
    expect((await decided('git pull', 'none', 'full', 'ask', { pattern: true })).verdict).toBe('allow');
  });

  it.each([['Bash(git:*)'], ['Bash(git pull:*)'], ['Bash(*)']])('is not covered by the allow rule %s', async rule => {
    for (const mode of ['ask', 'auto'] as const) {
      const decision = await decided('git pull', 'rules', 'full', mode, { rules: [rule] });
      expect(decision.codes, mode).toContain(STOP);
      expect(decision.verdict, mode).toBe('ask');
    }
    // The same rule covers the call where the session set nothing up.
    expect((await decided('git pull', 'none', 'full', 'ask', { rules: [rule] })).verdict).toBe('allow');
  });
});

describe('git with a program the call itself sets up, outside the full sandbox', () => {
  const ONE_CALL = [
    'git -c core.sshCommand=./ssh.sh fetch',
    'git --config-env=core.sshCommand=SSH_CMD fetch',
    'git -c core.pager=./pager.sh log',
    'GIT_SSH_COMMAND=./ssh.sh git fetch',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=./pager.sh git log',
    'export GIT_SSH_COMMAND=./ssh.sh; git fetch',
    'GIT_EXTERNAL_DIFF=./diff.sh git diff',
    'git config core.pager ./pager.sh && git log',
    'git config url.ext::sh.insteadOf https:// && git fetch',
    "git remote add evil 'ext::sh -c x'",
  ];

  it.each(ONE_CALL)('asks in Approve for me with no sandbox and runs in Full access: %s', async command => {
    for (const profile of ['guard', 'none'] as const) await expectAsksOutside(command, 'words', profile);
  });

  it.each(ONE_CALL)('raises no new reason inside the full sandbox: %s', async command => {
    const auto = await decided(command, 'words', 'full', 'auto');
    if (auto.prompt.sandboxed) expect(auto.codes).not.toContain(STOP);
  });

  it('asks for a routed-out fetch that sets its own ssh command', () =>
    expectAsksOutside('git -c core.sshCommand=./ssh.sh fetch', 'words', 'full'));

  it.each(['git -c core.pager=cat log', 'git -c user.name=x commit -m x'])(
    'runs %s, which sets no program',
    async command => {
      for (const profile of ['guard', 'none'] as const) {
        expect((await decided(command, 'words', profile, 'auto')).codes, profile).not.toContain(STOP);
      }
    }
  );
});

describe('git reading a program setting from a config file this session wrote', () => {
  describe.each([
    ['included', 'a project file the config includes'],
    ['configTool', '.git/config written through the file tools'],
    ['hooksPath', 'core.hooksPath set to a folder that already existed'],
  ] as const)('%s (%s)', (fixture, _about) => {
    it.each(['git fetch', 'git pull', 'git push'])('asks for %s, which runs outside the full sandbox', command =>
      expectAsksOutside(command, fixture, 'full')
    );

    it.each(['git status', 'git diff'])(
      'asks for %s with no sandbox, and runs it inside the full sandbox',
      async command => {
        await expectAsksOutside(command, fixture, 'guard');
        const inside = await decided(command, fixture, 'full', 'auto');
        expect(inside.codes).not.toContain(STOP);
        expect(inside.verdict).toBe('allow');
      }
    );
  });

  it.each([
    ['email', 'git config user.email'],
    ['remote', 'git remote add and git pull'],
  ] as const)('does not count the config writes in %s (%s)', async (fixture, _about) => {
    for (const command of ['git fetch', 'git push', 'git status']) {
      const auto = await decided(command, fixture, 'guard', 'auto');
      expect(auto.codes, command).not.toContain(STOP);
      expect(auto.verdict, command).toBe('allow');
    }
  });
});
