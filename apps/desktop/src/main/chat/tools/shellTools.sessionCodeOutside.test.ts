import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatApprovalMode } from '@shared/chat';
import { decideCall, isOutsideSandboxShell } from '../permissions/decideCall';
import { resolveSubject } from '../permissions/resolveSubject';
import { compileRule, parseRule, PermissionRuleSet, type CompiledRule } from '../permissions/rules';
import { permissionSubject } from '../permissions/subject';
import type { ApprovalGate } from './ApprovalGate';
import { recordSessionWrite } from './sessionScripts';
import { shellApproval } from './shellTools';
import type { ApprovalPrompt, ToolContext } from './types';

// The approval decision never runs sandbox-exec, so each profile is reached on every platform with the check faked.
const host = vi.hoisted(() => ({ sandboxAvailable: true }));
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => host.sandboxAvailable,
}));
// Whether the shell's git refuses to find a bare repository by itself, which depends on its version.
const bareGit = vi.hoisted(() => ({ refuses: true }));
vi.mock('./shellWrites', async importOriginal => ({
  ...(await importOriginal<typeof import('./shellWrites')>()),
  gitRefusesImplicitBare: async () => bareGit.refuses,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

/** `full` is the sandbox offered; `guard` the sandbox setting off on macOS; `none` no profile. */
type Profile = 'full' | 'guard' | 'none';

/** Fixture folders, each with its own chat. */
type Fixture = 'chains' | 'exact' | 'paths' | 'before' | 'clean' | 'plain' | 'laundered' | 'inline' | 'bare';

const STOP = 'session-code-outside';
const SENTENCE = 'Runs code set up in this session outside the sandbox.';

/** Calls that run code the session wrote, each with a network part that routes the whole call outside. */
const CHAINS = [
  './x.sh; git fetch',
  './x.sh && curl https://example.com',
  '. ./envrc; git fetch',
  'node build.js && git push',
  'git rebase -x ./x.sh main; git push',
  'npm install',
];

/** The same code with nothing that needs the network, so the call runs inside the full sandbox. */
const INSIDE = ['./x.sh', '. ./envrc && ls', 'node build.js', 'git rebase -x ./x.sh main'];

let base: string;
const folders = {} as Record<Fixture, string>;

const sessionOf = (fixture: Fixture): string => `session-code-${fixture}`;
const session = (fixture: Fixture): ToolContext => ({ sessionId: sessionOf(fixture) }) as ToolContext;

const contextFor = (fixture: Fixture, profile: Profile): ToolContext => {
  host.sandboxAvailable = profile !== 'none';
  return {
    roots: [folders[fixture]],
    workingDirectory: folders[fixture],
    signal: new AbortController().signal,
    sessionId: sessionOf(fixture),
    ...(profile === 'full' ? { shellSandbox: true } : {}),
  };
};

async function folder(fixture: Fixture): Promise<string> {
  const path = join(base, fixture);
  await mkdir(path, { recursive: true });
  execFileSync('git', ['init', '-q', path]);
  folders[fixture] = path;
  return path;
}

/** A file this chat wrote through the file tools. */
async function written(fixture: Fixture, name: string, content: string, mode = 0o644): Promise<void> {
  const path = join(folders[fixture], name);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, content, { mode });
  await recordSessionWrite(session(fixture), path);
}

/** The call as the chat loop sees it: its approval, which records the writes it makes. Nothing is run. */
const ran = (fixture: Fixture, command: string): Promise<ApprovalPrompt> =>
  shellApproval('bash_execute', { command }, contextFor(fixture, 'full'));

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-session-code-')));

  for (const fixture of ['chains', 'exact'] as const) {
    await folder(fixture);
    await written(fixture, 'x.sh', '#!/bin/sh\nexit 0\n', 0o755);
    await written(fixture, 'envrc', 'export A=1\n');
    await written(fixture, 'build.js', 'console.log(1)\n');
    await written(fixture, 'package.json', '{"scripts":{"postinstall":"node build.js"}}\n');
  }
  await written('chains', join('sub', 'y.sh'), '#!/bin/sh\nexit 0\n', 0o755);

  // A chat whose only writes are the ones its inline-code calls make.
  await folder('inline');

  // A bare repository the chat wrote inside a project, with a program setting in its config.
  await folder('bare');
  await written('bare', join('h', 'HEAD'), 'ref: refs/heads/main\n');
  await written('bare', join('h', 'config'), '[core]\n\tbare = true\n\tsshCommand = ./ssh.sh\n');
  await written('bare', join('h', 'objects', '.keep'), '');
  await written('bare', join('h', 'refs', '.keep'), '');

  await folder('paths');
  await written('paths', join('pbin', 'ssh'), '#!/bin/sh\nexit 0\n', 0o755);
  await written('paths', join('h', '.gitconfig'), '[core]\n\tsshCommand = ./pbin/ssh\n');
  await written('paths', join('xdg', 'git', 'config'), '[core]\n\tsshCommand = ./pbin/ssh\n');

  // A script that was on disk before the session; the chat wrote only a note.
  const before = await folder('before');
  await writeFile(join(before, 'old.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await written('before', 'notes.txt', 'x\n');

  // A chat that wrote nothing.
  await folder('clean');

  // git's own config write, in a call that sets no program.
  await folder('plain');
  await ran('plain', 'git config user.email t@example.com');

  // A program setting the chat wrote into the config, then a plain write of the same file by git.
  const laundered = await folder('laundered');
  execFileSync('git', ['-C', laundered, 'config', 'core.sshCommand', './ssh.sh']);
  await recordSessionWrite(session('laundered'), join(laundered, '.git', 'config'));
  await ran('laundered', 'git config user.email t@example.com');
});

afterAll(async () => {
  host.sandboxAvailable = true;
  await rm(base, { recursive: true, force: true });
});

const ruleSet = (texts: readonly string[]): PermissionRuleSet => {
  const compiled: CompiledRule[] = [];
  for (const text of texts) {
    const parsed = parseRule(text, { native: true });
    if (!parsed.ok) throw new Error(parsed.reason);
    const rule = compileRule(
      parsed.rule,
      'allow',
      { id: 'test', label: 'Test' },
      { home: base, root: base, cwd: base }
    );
    if (rule) compiled.push(rule);
  }
  return new PermissionRuleSet(compiled, () => []);
};

/** A chat that answered "Allow commands like this" for every command, over every reason the card gave. */
const patternGate = {
  allowedPatterns: () => [{ pattern: '*', askedOver: { has: () => true } }],
  isStanding: () => null,
  coversCommands: () => true,
  coversShape: () => false,
  uncoveredDirectories: (_: string, directories: readonly string[]) => [...directories],
} as unknown as ApprovalGate;

/** A chat that answered "Allow in this chat" for exactly the call keyed `answered`, and nothing else. */
const standingGate = (answered: string): ApprovalGate =>
  ({
    allowedPatterns: () => [],
    isStanding: (_session: string, key: string) => (key === answered ? {} : null),
    coversCommands: () => false,
    coversShape: () => false,
    uncoveredDirectories: (_: string, directories: readonly string[]) => [...directories],
  }) as unknown as ApprovalGate;

type Answers = { rules?: readonly string[]; standing?: string; pattern?: true };

async function decided(
  command: string,
  fixture: Fixture,
  profile: Profile,
  mode: ChatApprovalMode,
  answers: Answers = {}
): Promise<{ verdict: string; codes: readonly string[]; prompt: ApprovalPrompt }> {
  const context = contextFor(fixture, profile);
  const prompt = await shellApproval('bash_execute', { command }, context);
  const subject = await resolveSubject(
    permissionSubject({ name: 'bash_execute', input: { command } }, prompt, context)
  );
  const gate = answers.standing ? standingGate(answers.standing) : answers.pattern ? patternGate : undefined;
  const { decision } = decideCall({
    name: 'bash_execute',
    prompt,
    subject,
    rules: answers.rules ? ruleSet(answers.rules) : undefined,
    command,
    mode,
    looping: false,
    ...(gate ? { gate } : {}),
    sessionId: sessionOf(fixture),
  });
  return { verdict: decision.verdict, codes: prompt.reasonCodes ?? [], prompt };
}

async function expectAsksOutside(command: string, fixture: Fixture, profile: Profile): Promise<void> {
  const auto = await decided(command, fixture, profile, 'auto');
  expect(auto.prompt.stopCodes?.auto, `${command} ${profile}`).toContain(STOP);
  expect(auto.prompt.reasons).toContain(SENTENCE);
  expect(auto.verdict, `${command} ${profile}`).toBe('ask');
  const full = await decided(command, fixture, profile, 'full');
  expect(full.prompt.stopCodes?.full ?? [], `${command} ${profile}`).not.toContain(STOP);
  expect(full.verdict, `${command} ${profile} in Full access`).toBe('allow');
}

async function expectQuiet(command: string, fixture: Fixture, profile: Profile): Promise<void> {
  const auto = await decided(command, fixture, profile, 'auto');
  expect(auto.codes, `${command} ${profile}`).not.toContain(STOP);
  expect(auto.prompt.stopCodes?.auto ?? [], `${command} ${profile}`).not.toContain(STOP);
}

describe('code this session set up, run outside the full sandbox', () => {
  describe.each(['full', 'guard', 'none'] as const)('with the profile %s', profile => {
    it.each(CHAINS)('asks in Approve for me and runs in Full access: %s', command =>
      expectAsksOutside(command, 'chains', profile)
    );
  });

  it.each(INSIDE)('is quiet inside the full sandbox, naming the code: %s', async command => {
    const auto = await decided(command, 'chains', 'full', 'auto');
    expect(auto.codes).not.toContain(STOP);
    expect(auto.codes).toContain('session-code');
    expect(auto.verdict).toBe('allow');
  });

  it('lets an exact answer cover the call until the script is rewritten', async () => {
    const command = './x.sh; git fetch';
    const unanswered = await decided(command, 'exact', 'full', 'auto');
    expect(unanswered.verdict).toBe('ask');
    const answer = unanswered.prompt.chatKey ?? unanswered.prompt.key;
    expect((await decided(command, 'exact', 'full', 'auto', { standing: answer })).verdict).toBe('allow');
    await written('exact', 'x.sh', '#!/bin/sh\nexit 1\n', 0o755);
    const rewritten = await decided(command, 'exact', 'full', 'auto', { standing: answer });
    expect(rewritten.codes).toContain(STOP);
    expect(rewritten.verdict).toBe('ask');
  });

  it.each([
    ['the allow rule Bash(*)', { rules: ['Bash(*)'] }],
    ['allow rules for each command', { rules: ['Bash(./x.sh:*)', 'Bash(git fetch:*)'] }],
    ['a pattern answer for every command', { pattern: true }],
  ] as const)('is not covered by %s', async (_about, answers: Answers) => {
    for (const mode of ['ask', 'auto'] as const) {
      const decision = await decided('./x.sh; git fetch', 'chains', 'full', mode, answers);
      expect(decision.codes, mode).toContain(STOP);
      expect(decision.verdict, mode).toBe('ask');
    }
    // The same answer covers the same call in a chat that wrote nothing.
    expect((await decided('./x.sh; git fetch', 'clean', 'full', 'ask', answers)).verdict).toBe('allow');
  });
});

describe('a program or script path bash fills in', () => {
  it.each(['sh "$PWD/x.sh"; git fetch', 'sh "${PWD}/x.sh" && git push', '"$PWD/x.sh"; git fetch'])(
    'resolves $PWD to the folder the call runs in: %s',
    command => expectAsksOutside(command, 'chains', 'full')
  );

  it.each([
    'S=./x.sh; sh "$S"; git fetch',
    'S=x.sh && sh "./$S" && git push',
    'for f in x.sh; do sh "$f"; done; git fetch',
    'for f in ./*.sh; do sh "$f"; done; git fetch',
  ])('follows a variable the call gives a literal value: %s', command => expectAsksOutside(command, 'chains', 'full'));

  it.each([
    '"$EDITOR" notes.txt; git fetch',
    '$(which node) -v; git fetch',
    'sh "$SCRIPT_DIR/build.sh"; git fetch',
    'python3 "$VIRTUAL_ENV/bin/tool" && git push',
    '$SHELL -c true; git fetch',
    'for f in a b; do "$f"; done; git fetch',
    'for f in $(ls); do sh "$f"; done; git fetch',
  ])('is quiet for a variable the call does not give a literal value: %s', async command => {
    // A chat that wrote one unrelated file, and one that wrote scripts.
    await expectQuiet(command, 'before', 'full');
    await expectQuiet(command, 'chains', 'full');
  });

  // Not in the chat that wrote scripts: there `pnpm` reads the package.json it wrote, which counts on its own.
  it('is quiet for a program path from a command substitution', () =>
    expectQuiet('"$(pnpm bin)/vitest" run; git fetch', 'before', 'full'));

  it('is quiet for $PWD naming a file this session did not write', () =>
    expectQuiet('sh "$PWD/other.sh"; git fetch', 'chains', 'full'));

  it('leaves an inline -c string to the scan of unread code', () =>
    expectQuiet('git fetch; sh -c "echo $X"', 'chains', 'full'));
});

describe('an interpreter given inline code', () => {
  it.each([
    "perl -pi -e 's/a/b/' src/a.ts; git push origin x",
    "perl -pe 's/a/b/' build.js; git push origin x",
    "python3 -c 'print(1)' build.js; git push origin x",
    'node -e 1 build.js; git push origin x',
  ])('reads its operands as data: %s', async command => {
    await expectQuiet(command, 'inline', 'full');
    await expectQuiet(command, 'chains', 'full');
  });
});

describe('a folder change through $PWD or a followed variable', () => {
  it.each([
    'cd "$PWD/sub" && ./y.sh; git fetch origin',
    'cd $PWD/sub && ./y.sh; git fetch origin',
    'cd ${PWD}/sub && ./y.sh; git fetch origin',
    'D=sub; cd "$D" && ./y.sh; git fetch origin',
    'cd sub && ./y.sh; git fetch origin',
  ])('runs the script from the folder it names: %s', command => expectAsksOutside(command, 'chains', 'full'));
});

describe('a program variable git runs, naming a file this session wrote', () => {
  it.each(['GIT_PAGER', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_EXTERNAL_DIFF', 'GIT_PROXY_COMMAND'])(
    'asks for %s=./x.sh git fetch origin',
    variable => expectAsksOutside(`${variable}=./x.sh git fetch origin`, 'chains', 'full')
  );

  it('is quiet for one that names no file this session wrote', () =>
    expectQuiet('GIT_PAGER=cat git fetch origin', 'chains', 'full'));
});

describe('a bare repository this session wrote', () => {
  const BARE_CALLS = ['git -C h fetch origin', 'cd h && git fetch origin'];

  it.each(BARE_CALLS)("asks outside the full sandbox where the shell's git finds it: %s", async command => {
    bareGit.refuses = false;
    try {
      await expectAsksOutside(command, 'bare', 'full');
    } finally {
      bareGit.refuses = true;
    }
  });

  // Desktop launches git with safe.bareRepository=explicit (commandLaunch.ts), so 2.38 and later run nothing there.
  it.each(BARE_CALLS)("is quiet where the shell's git refuses to find it by itself: %s", command =>
    expectQuiet(command, 'bare', 'full')
  );

  it.each(['git --git-dir=h fetch origin', 'GIT_DIR=h git fetch origin'])('asks when the call names it: %s', command =>
    expectAsksOutside(command, 'bare', 'full')
  );
});

describe('a command git runs', () => {
  it.each([
    'git rebase -x "sh x.sh" main; git push',
    'git rebase --exec ./x.sh main; git push',
    'git bisect run ./x.sh; git push',
    'git bisect run sh x.sh; git push',
  ])('checks it as a part of the call: %s', command => expectAsksOutside(command, 'chains', 'full'));

  it('is quiet for a command that runs no file this session wrote', () =>
    expectQuiet('git bisect run make test; git push', 'chains', 'full'));
});

describe('a variable pointed into a folder this session wrote', () => {
  it.each([
    'PATH="$PWD/pbin:$PATH" git fetch',
    'PATH=$PWD/pbin:$PATH git fetch origin',
    'export PATH="$PWD/pbin:$PATH"; git fetch',
    'HOME="$PWD/h" git fetch',
    'HOME="$PWD/h" curl https://example.com',
    'XDG_CONFIG_HOME="$PWD/xdg" git fetch',
    'GIT_DIR="$PWD/h" git fetch',
  ])('asks outside the full sandbox: %s', command => expectAsksOutside(command, 'paths', 'full'));

  it.each(['PATH="/usr/local/bin:$PATH" git fetch', 'HOME="$PWD/elsewhere" git fetch'])(
    'is quiet for a folder the session did not write: %s',
    command => expectQuiet(command, 'paths', 'full')
  );
});

describe('calls that run no code this session set up', () => {
  it('is quiet for a routed-out call running a script that was on disk before the session', () =>
    expectQuiet('./old.sh && git fetch', 'before', 'full'));

  it.each(['pnpm test && git push', 'git fetch'])('is quiet with nothing written: %s', command =>
    expectQuiet(command, 'clean', 'full')
  );

  it("is quiet for a fetch after git's own config write", () => expectQuiet('git fetch', 'plain', 'full'));

  it('asks for a fetch after a program setting the session wrote, then a plain write of the same file', () =>
    expectAsksOutside('git fetch', 'laundered', 'full'));
});

describe('session code in a command the scan could not read at all', () => {
  const padded = `${'true; '.repeat(3000)}./x.sh`;

  it.each(['guard', 'none'] as const)(
    'asks outside the full sandbox with the profile %s, offering no saved rule',
    async profile => {
      const auto = await decided(padded, 'chains', profile, 'auto');
      expect(auto.codes).toContain('session-code-unchecked');
      expect(auto.prompt.effects).toContain('session-code-outside');
      expect(isOutsideSandboxShell('bash_execute', auto.prompt)).toBe(false);
      expect(auto.verdict).toBe('ask');
    }
  );

  it('is quiet inside the full sandbox', async () => {
    const auto = await decided(padded, 'chains', 'full', 'auto');
    expect(auto.codes).not.toContain('session-code-unchecked');
    expect(auto.prompt.effects ?? []).not.toContain('session-code-outside');
  });
});
