import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatApprovalMode } from '@shared/chat';
import { decideCall } from '../permissions/decideCall';
import { resolveSubject } from '../permissions/resolveSubject';
import { compileRule, parseRule, PermissionRuleSet, type CompiledRule } from '../permissions/rules';
import { permissionSubject } from '../permissions/subject';
import type { ApprovalGate } from './ApprovalGate';
import { scanNotFullyRead, scanShell } from './shellScan';
import { shellApproval } from './shellTools';
import { containsUnreadWrites, takeSandboxPlan } from './sandboxRouting';
import type { ToolContext } from './types';

// The approval decision never runs sandbox-exec, so each profile is reached on every platform with the check faked.
const host = vi.hoisted(() => ({ sandboxAvailable: true, protectedPlacesCreatable: false }));
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => host.sandboxAvailable,
  protectedPlacesCreatable: () => host.protectedPlacesCreatable,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

/** How each profile is reached: `full` is the sandbox; `guard` the sandbox setting off on macOS; `none` no profile. */
type Profile = 'full' | 'guard' | 'none';
const PROFILES: readonly Profile[] = ['full', 'guard', 'none'];
const CONTAINED = ['full', 'guard'] as const;

let base: string;
let project: string;
let home: string;
beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-unread-write-')));
  project = join(base, 'project');
  home = join(base, 'home');
  await mkdir(join(project, 'src'), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(project, 'f'), 'echo hi\n');
  await writeFile(join(project, 'run.sh'), 'echo hi > out.txt\n');
  execFileSync('git', ['init', '-q', project]);
  vi.stubEnv('HOME', home);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});
afterEach(() => {
  host.sandboxAvailable = true;
  host.protectedPlacesCreatable = false;
  chat = 's1';
});

// Each test file run shares one chat, whose earlier calls may have rewritten the repository (and so its hooks folder).
let chat = 's1';
const contextFor = (profile: Profile): ToolContext => {
  host.sandboxAvailable = profile !== 'none';
  return {
    roots: [project],
    workingDirectory: project,
    signal: new AbortController().signal,
    sessionId: chat,
    ...(profile === 'full' ? { shellSandbox: true } : {}),
  };
};

const ruleSet = (texts: readonly string[]): PermissionRuleSet => {
  const compiled: CompiledRule[] = [];
  for (const text of texts) {
    const parsed = parseRule(text, { native: true });
    if (!parsed.ok) throw new Error(parsed.reason);
    const rule = compileRule(
      parsed.rule,
      'allow',
      { id: 'test', label: 'Test' },
      { home, root: project, cwd: project }
    );
    if (rule) compiled.push(rule);
  }
  return new PermissionRuleSet(compiled, () => []);
};

/** A chat that answered "Allow in this chat" for exactly this call, and nothing else. */
const standingGate = {
  allowedPatterns: () => [],
  isStanding: () => ({}),
  coversCommands: () => false,
  coversShape: () => false,
  uncoveredDirectories: (_: string, directories: readonly string[]) => [...directories],
} as unknown as ApprovalGate;

async function decided(
  command: string,
  profile: Profile,
  mode: ChatApprovalMode,
  answers: { rules?: readonly string[]; standing?: boolean } = {}
): Promise<{ verdict: string; codes: readonly string[] }> {
  const context = contextFor(profile);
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
    ...(answers.standing ? { gate: standingGate } : {}),
    sessionId: 's1',
  });
  return { verdict: decision.verdict, codes: prompt.reasonCodes ?? [] };
}

/** Code the scan does not read, or a write it cannot place, in a part that can write locally. */
const UNREAD_WRITES = [
  'python3 -c \'open("out.txt", "w")\'',
  'node -e \'require("fs").writeFileSync("out.txt", "x")\'',
  'perl -e \'open F, ">out.txt"\'',
  'ruby -e \'File.write("out.txt", "x")\'',
  'php -r \'file_put_contents("out.txt", "x");\'',
  'deno eval \'Deno.writeTextFileSync("out.txt", "x")\'',
  'eval "$X"',
  'cd src && bash -c "$(cat ../f)"',
  'cd $VAR && echo x > settings.json',
  'cd "$(dirname "$0")" && rm -rf build',
  'sh <<EOF\necho x > out.txt\nEOF',
  'cat f | sh',
  'bash <(echo x)',
  'source <(cat f)',
  '. /dev/stdin',
  'eval "$(cat)"',
  'BASH_ENV=f bash run.sh',
  'env BASH_ENV=f bash run.sh',
  'export ENV=f; sh run.sh',
  'bash --rcfile f',
  'find . -exec sh -c "$X" \\;',
  'xargs sh -c "$X"',
  'cd src && sh -c \'eval "$Y"\'',
  'rm -rf $X',
  'echo x > "$F"',
  'awk \'BEGIN { system("touch out.txt") }\'',
  "sed 's/a/b/w out.txt' f",
  'export PATH="$(pnpm bin):$PATH" && git st',
  'PATH=$X:$PATH git status',
  'env PATH="$(pnpm bin):$PATH" make',
  'touch $F',
  'chmod 644 $F',
  'chown me $F',
  'mkdir -p $D',
  'truncate -s 0 $F',
  'dd if=f of=$F',
  'mv $A $B',
  'tee $F',
  'xargs rm',
  'cat list.txt | xargs rm',
  'xargs chmod 644',
  'rm ./$F',
  'rm src/$F',
  'rm -- "$F"',
  'rm *$X',
  'rmdir $D',
  'unlink $F',
  'shred $F',
  'find $D -exec chmod 644 {} \\;',
  'find $D -execdir touch {} \\;',
  'find $D -ok mv {} b \\;',
  'find . -exec cp {} $X \\;',
  'parallel rm ::: $F',
  'ls | parallel rm {}',
  'parallel -a list rm',
  'git -C $X reset --hard',
  'git --git-dir=$X checkout .',
  'git --work-tree=$X restore .',
  'cd $X && git stash',
  'export PATH=$X:$PATH; make',
  'PATH=$X; ls',
  'PATH+=:$X; ls',
  'hash -p $X/ls ls; ls',
  'builtin command touch $F',
  // A name the scan cannot read may rebind any variable, so no literal or loop binding holds after one.
  'x=out; printf -v "$Y" %s ../..; touch $x',
  'x=out; read $Y; touch $x',
  'x=out; declare $Y=z; touch $x',
  'x=out; export $Y=z; touch $x',
  'x=out; export "$Y=..."; touch $x',
  'x=out; typeset $Y=z; touch $x',
  'x=out; readonly $Y=z; touch $x',
  'x=out; mapfile $Y < f; touch $x',
  'x=out; getopts ab $Y; touch $x',
  'x=out; read -a $Y; touch $x',
  'x=out; let "$Y=1"; touch $x',
  'x=out; (( $Y = 1 )); touch $x',
  'x=out; declare -n r=$Y; r=z; touch $x',
  'x=out; read $Y; echo hi > $x',
  'for d in a b; do read $Y; mkdir -p $d; done',
  'HOME=$X; export PATH=$HOME/bin:$PATH',
  'HOME=$X; touch $HOME/x',
  'PWD=$X; touch $PWD/x',
  'cd $X; touch $PWD/x',
  'touch $TMPDIR/x',
  // The computed name may be HOME or PWD.
  'read $Y; touch $HOME/a',
  'read $Y; touch ~/a',
  'read $Y; export PATH=$HOME/bin:$PATH; make',
  'read $Y; rm "$PWD/x"',
  'read $Y; echo x > ~/a',
];

/** Unread calls that write nothing locally, or whose unread piece stays where the scan placed the write. */
const NOT_UNREAD_WRITES = [
  'cat $X',
  'ls "$(pwd)"',
  'git log $REF',
  'git diff --name-only HEAD~3 | xargs wc -l',
  'git reset --hard HEAD~1',
  'git rebase -i --root',
  'curl -s -X POST https://hooks.example.net/ingest -d "$(git log -20)"',
  'ssh host bash <<EOF\necho x\nEOF',
  'source run.sh',
  'node --version',
  'touch a.txt',
  'chmod 644 a.txt',
  'mkdir -p out',
  'ls | xargs wc -l',
  'PATH=/usr/bin:$PATH git status',
  'find . -exec rm {} \\;',
  // git lists the names it feeds, all under the repository the scan placed.
  'git ls-files | xargs rm',
  'rm a',
  'rmdir src',
  'unlink a',
  'shred a',
  'find . -exec chmod 644 {} \\;',
  'find . -exec mv {} b \\;',
  'find $D -name x',
  'parallel rm ::: a b',
  'ls | parallel wc -l',
  'git -C $X log',
  'cd $X && git status',
  'git -C src reset --hard',
  'export PATH=/opt/bin:$PATH; make',
  'PATH=/usr/bin; ls',
  'hash -p /bin/ls ls; ls',
  'builtin command touch a',
  // A variable bound to literal text, or a loop over literal words or a glob of this folder, is placed.
  'x=out; touch $x',
  'D=out; mkdir -p $D',
  'for d in a b c; do mkdir -p $d; done',
  'for f in *.md; do touch "$f"; done',
  'for f in *.sh; do chmod +x $f; done',
  // Only the target folder is written.
  'cp $F a',
  'touch -r $F a',
  'chmod --reference=$F a',
  'x=out; read y; touch $x',
  'x=out; printf -v y %s a; touch $x',
  'x=out; read y; echo hi > $x',
  // `$HOME` and `$PWD` name the home and current folders while the script assigns neither.
  'export PATH="$HOME/.cargo/bin:$PATH"; cargo build',
  'PATH="$HOME/.bun/bin:$PATH" bun i',
  'export PATH=$HOME/bin:$PATH',
  'rm "$PWD/x"',
  'rm -rf $PWD/dist',
  'touch $PWD/x',
  'echo x > $PWD/y',
  'touch ${HOME}/x',
  'read y; touch $HOME/a',
  'read y; touch ~/a',
  'read y; export PATH=$HOME/bin:$PATH; make',
  'read y; rm "$PWD/x"',
  'read y; echo x > ~/a',
];

/** Writes the scan reads in full. */
const READ_WRITES = ['echo x > out.txt', 'npm test', 'git commit -m x'];

describe('a write the scan did not read, outside a profile that contains it', () => {
  it('counts the sandbox and the protected-paths profile as containing it, and the engine variant and no profile as not', () => {
    expect(containsUnreadWrites('full')).toBe(true);
    expect(containsUnreadWrites('guard')).toBe(true);
    expect(containsUnreadWrites('none')).toBe(false);
    expect(containsUnreadWrites('guard-engine')).toBe(false);
  });

  it('counts neither profile as containing it where a protected place missing at launch can still be created', () => {
    host.protectedPlacesCreatable = true;
    expect(containsUnreadWrites('full')).toBe(false);
    expect(containsUnreadWrites('guard')).toBe(false);
    expect(containsUnreadWrites('none')).toBe(false);
    expect(containsUnreadWrites('guard-engine')).toBe(false);
  });

  it.each(['full', 'guard'] as const)(
    'asks for an unread write under the %s profile where a protected place can still be created',
    async profile => {
      host.protectedPlacesCreatable = true;
      for (const mode of ['auto', 'full'] as const) {
        const { codes } = await decided("python3 -c 'print(1)'", profile, mode);
        expect(codes, `${profile} ${mode}`).toContain('unread-write');
      }
    }
  );

  it.each(UNREAD_WRITES)('asks in Approve for me and Full access with no profile: %j', async command => {
    for (const mode of ['auto', 'full'] as const) {
      const { verdict, codes } = await decided(command, 'none', mode);
      expect(codes, mode).toContain('unread-write');
      expect(verdict, mode).toBe('ask');
    }
  });

  it.each(UNREAD_WRITES)('runs it again once allowed in this chat for the exact call: %j', async command => {
    for (const mode of ['auto', 'full'] as const) {
      expect((await decided(command, 'none', mode, { standing: true })).verdict, mode).not.toBe('ask');
    }
  });

  it.each([
    ["python3 -c 'print(1)'", 'Bash(python3:*)'],
    ["node -e 'console.log(1)'", 'Bash(node:*)'],
    ["perl -e 'print 1'", 'Bash(perl:*)'],
    ['BASH_ENV=f bash run.sh', 'Bash(bash:*)'],
  ])(
    'settles %j with a saved rule for that exact command, and not with a prefix rule for its program',
    async (command, prefix) => {
      // A chat that wrote nothing, so no file the command reads is this session's code.
      chat = `fresh-${command}`;
      for (const mode of ['auto', 'full'] as const) {
        expect((await decided(command, 'none', mode, { rules: [`Bash(${command})`] })).verdict, mode).toBe('allow');
        expect((await decided(command, 'none', mode, { rules: [prefix] })).verdict, mode).toBe('ask');
        expect((await decided(command, 'none', mode, { rules: ['Bash(*)'] })).verdict, mode).toBe('allow');
      }
    }
  );

  it.each([
    ["python3 -c 'print(1)'", 'Bash(python3 -c *)', 'Bash(python3:*)'],
    ["node -e 'console.log(1)'", 'Bash(node -e *)', 'Bash(node:*)'],
  ])(
    'settles %j with a rule that names its inline form (%s), and not with a program rule',
    async (command, form, program) => {
      for (const mode of ['auto', 'full'] as const) {
        expect((await decided(command, 'none', mode, { rules: [form] })).verdict, `${mode} ${form}`).toBe('allow');
        expect((await decided(command, 'none', mode, { rules: [program] })).verdict, `${mode} ${program}`).toBe('ask');
      }
    }
  );

  it('settles eval with a rule that names it', async () => {
    for (const mode of ['auto', 'full'] as const) {
      expect((await decided('eval "$X"', 'none', mode, { rules: ['Bash(eval:*)'] })).verdict, mode).toBe('allow');
    }
  });

  it('asks in Ask mode on every profile', async () => {
    for (const profile of PROFILES) {
      expect((await decided("python3 -c 'print(1)'", profile, 'ask')).verdict, profile).toBe('ask');
    }
  });

  // One command per cause: inline code, a shell on standard input, dynamic eval, a startup file, an acting sed
  // script and an unplaced redirect. (An unplaced delete asks on its own reason as well.)
  it.each([
    "python3 -c 'print(1)'",
    'cat f | sh',
    'eval "$X"',
    'BASH_ENV=f bash run.sh',
    "sed 's/a/b/w out.txt' f",
    'echo x > "$F"',
  ])('runs %j under either sandbox profile without a card', async command => {
    // A chat that wrote nothing, so no file the command reads is this session's code.
    chat = `fresh-${command}`;
    for (const profile of CONTAINED) {
      for (const mode of ['auto', 'full'] as const) {
        const { verdict, codes } = await decided(command, profile, mode);
        expect(codes, `${profile} ${mode}`).not.toContain('unread-write');
        expect(verdict, `${profile} ${mode}`).toBe('allow');
      }
    }
  });

  // One that may write a protected place launches with no profile once approved, so it carries both reasons.
  it.each(UNREAD_WRITES)(
    'raises unread-write under either sandbox profile only beside a protected write: %j',
    async command => {
      for (const profile of CONTAINED) {
        const { codes } = await decided(command, profile, 'auto');
        expect(codes.includes('unread-write'), profile).toBe(codes.includes('protected-location'));
      }
    }
  );

  it.each([...NOT_UNREAD_WRITES, ...READ_WRITES])('raises no unread-write on any profile: %j', async command => {
    for (const profile of PROFILES) {
      expect((await decided(command, profile, 'auto')).codes, profile).not.toContain('unread-write');
    }
  });

  it.each(READ_WRITES)('runs a write it reads in full on every profile: %j', async command => {
    chat = `fresh-${command}`;
    for (const profile of PROFILES) {
      for (const mode of ['auto', 'full'] as const) {
        expect((await decided(command, profile, mode)).verdict, `${profile} ${mode}`).toBe('allow');
      }
    }
  });

  it('decides a part that runs unread code part by part inside the sandbox, as a whole outside it', async () => {
    const command = 'git checkout -- src && eval "$Y"';
    // A chat of its own: what earlier calls in a chat may have written under .git is weighed for this git part.
    const inside = await shellApproval('bash_execute', { command }, { ...contextFor('full'), sessionId: 'by-part' });
    const outside = await shellApproval('bash_execute', { command }, { ...contextFor('none'), sessionId: 'by-part' });
    expect(inside.byPartWithRules).toBe(true);
    expect(outside.byPartWithRules).toBeUndefined();
    expect(outside.reasonCodes).toContain('unread-write');
  });
});

describe('a write the scan did not read that also writes a protected place', () => {
  it('carries both reasons on the plan the launch uses, which leaves the sandbox', async () => {
    const vault = join(base, 'vault');
    await mkdir(vault, { recursive: true });
    const command = `python3 -c 'print(1)' && echo x > "${join(vault, 'out.txt')}"`;
    const context = { ...contextFor('full'), callId: 'c-protected', protectedPaths: [vault] };
    const prompt = await shellApproval('bash_execute', { command }, context);
    expect(prompt.reasonCodes).toEqual(expect.arrayContaining(['protected-location', 'unread-write']));
    const key = { sessionId: 's1', callId: 'c-protected', tool: 'bash_execute', cwd: '', command };
    expect(takeSandboxPlan(key)).toBe('none');
  });
});

describe('a command the scan could not read at all', () => {
  const padded = `${'true; '.repeat(3000)}echo x > out.txt`;

  it('asks in every mode with no profile, and keeps its own reason', async () => {
    for (const mode of ['auto', 'full'] as const) {
      const { verdict, codes } = await decided(padded, 'none', mode);
      expect(codes, mode).toEqual(['unread-write', 'unreadable']);
      expect(verdict, mode).toBe('ask');
    }
  });

  it('runs under either sandbox profile with only its own reason', async () => {
    for (const profile of CONTAINED) {
      for (const mode of ['auto', 'full'] as const) {
        const { verdict, codes } = await decided(padded, profile, mode);
        expect(codes, `${profile} ${mode}`).toEqual(['unreadable']);
        expect(verdict, `${profile} ${mode}`).toBe('allow');
      }
    }
  });
});

describe('git aliases and file listings beside a value the scan cannot prove', () => {
  let outside: string;
  afterAll(() => rm(outside, { recursive: true, force: true }));
  beforeAll(async () => {
    // The scan lets commands reach the temp folder, so it must not contain the fixture.
    await mkdir(join(base, 'tmp'));
    vi.stubEnv('TMPDIR', join(base, 'tmp'));
    execFileSync('git', ['config', 'alias.pf', 'push --force'], { cwd: project });
    execFileSync('git', ['config', 'alias.cl', 'clean -fdx'], { cwd: project });
    // The package folder: on Linux the fixture is under /tmp, where a delete is not outside the folders.
    outside = await mkdtemp(join(process.cwd(), '.b4m-unread-outside-'));
    await writeFile(join(outside, 'a'), '');
    await mkdir(join(project, '.claude'));
    await writeFile(join(project, '.claude', 'settings.json'), '{}');
  });

  it.each([
    ['[ $(git branch --show-current) = main ] && git pf', 'force-push'],
    ['v=$(jq -r .version package.json); [ $v = 1.2.3 ] && git pf', 'force-push'],
    ['[ -d $PWD/dist ] && git cl', 'git-clean'],
    ['n=$(cat count.txt); [ $n -gt 3 ] && find @outside -type f | xargs rm -rf', 'delete-outside-folders'],
    ['declare -$o v=1; git pf', 'force-push'],
    ['read -p "- [$d] " x; git cl', 'git-clean'],
    ['export "-$o" v; find @outside -type f | xargs rm -rf', 'delete-outside-folders'],
    ['printf "-{a,b}\\n" x; git ls-files -o | xargs rm -f', 'protected-location'],
    ['read -r$o x < count.txt; git pf', 'force-push'],
    ['readonly -$o v=1; echo x > ~/.claude/settings.json', 'protected-location'],
    ['builtin -- read "$n" < f; git pf', 'force-push'],
    ['builtin -- export "$n=1"; git pf', 'force-push'],
    ['builtin -- export GIT_DIR=.git; git pf', 'force-push'],
    ['getopts -- ab "$n"; git pf', 'force-push'],
    ['printf -v a -v "$n" x; git pf', 'force-push'],
    ['builtin declare "-"\\n r=x; git pf', 'force-push'],
    ['v=$(jq -r .version package.json); echo $((v+1)); git ls-files -o | xargs rm -f', 'protected-location'],
  ])('still reads what they stand for, and asks: %s', async (row, code) => {
    const command = row.replace('@outside', `'${outside}'`);
    for (const mode of ['ask', 'auto', 'full'] as const) {
      const { verdict, codes } = await decided(command, 'guard', mode);
      expect([mode, verdict]).toEqual([mode, 'ask']);
      expect(codes).toContain(code);
    }
  });

  it.each([
    '[ $(uname) = Darwin ] && rm -rf node_modules',
    '[ -d $PWD/dist ] && rm -rf dist',
    'x=$(cat count.txt); echo $((x+1)); rm -f out.txt',
    '(( $(cat count.txt) > 3 )) && rm -f *.log',
    '[ $(uname) = Darwin ] && find dist -name "*.map" -delete',
  ])('runs a delete whose place it reads where a protected place can still be created: %s', async command => {
    host.protectedPlacesCreatable = true;
    expect(scanNotFullyRead(await scanShell(command, project, [project]))).toBe(true);
    for (const mode of ['auto', 'full'] as const) {
      const { verdict, codes } = await decided(command, 'guard', mode);
      expect(codes, mode).not.toContain('unread-write');
      expect(verdict, mode).toBe('allow');
    }
  });

  it.each([
    'x=$(cat count.txt); echo $((x+1)); ln -s ../other o; rm -rf o/sub',
    'x=$(cat count.txt); echo $((x+1)); rm -f $F',
    'read "$n" < f; rm -rf dist',
    'x=$(cat count.txt); echo $((x+1)); cd $D; ls; rm -f out.txt',
    'x=$(cat count.txt); echo $((x+1)); ls a\\\nb; rm -f out.txt',
  ])('asks for a delete whose place it cannot read, whatever else is unproven: %s', async command => {
    host.protectedPlacesCreatable = true;
    for (const mode of ['auto', 'full'] as const) {
      const { verdict, codes } = await decided(command, 'guard', mode);
      expect(codes, mode).toContain('unread-write');
      expect(verdict, mode).toBe('ask');
    }
  });
});
