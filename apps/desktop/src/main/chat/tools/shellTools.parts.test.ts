import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { compileRule, parseRule, PermissionRuleSet, type CompiledRule } from '../permissions/rules';
import { everySessionRules, permissionSubject } from '../permissions/subject';
import { ApprovalGate } from './ApprovalGate';
import { runsCheckedInAuto } from './shellApproval.testHelper';
import { shellApproval } from './shellTools';
import * as sessionScripts from './sessionScripts';
import type { ApprovalPrompt, ToolContext } from './types';

// The approval depends on the sandbox profile, which a test host would otherwise pick: decide as on macOS,
// where the guard profile wraps every unsandboxed call (shellTools.unreadWrite.test.ts covers no profile).
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => true,
  protectedPlacesCreatable: () => false,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

function rules(allow: readonly string[], deny: readonly string[] = []): PermissionRuleSet {
  const compiled: CompiledRule[] = [];
  for (const [list, texts] of [
    ['allow', allow],
    ['deny', deny],
  ] as const) {
    for (const text of texts) {
      const parsed = parseRule(text);
      if (!parsed.ok) throw new Error(parsed.reason);
      const rule = compileRule(parsed.rule, list, { id: 't', label: 't' }, { home: '/nowhere', root: null, cwd: null });
      if (rule) compiled.push(rule);
    }
  }
  return new PermissionRuleSet(compiled);
}

/** Each sub-command is decided on its own unless what makes the script ask holds for all of it. */
describe('shellApproval per part', () => {
  let project: string;
  let context: ToolContext;

  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'b4m-parts-shell-')));
    await mkdir(join(project, 'src'));
    await writeFile(join(project, 'a'), 'a');
    context = { roots: [project], workingDirectory: project } as unknown as ToolContext;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  afterAll(() => rm(project, { recursive: true, force: true }));

  const approve = (command: string, extra: Partial<ToolContext> = {}): Promise<ApprovalPrompt> =>
    shellApproval('bash_execute', { command }, { ...context, ...extra });

  const parts = (prompt: ApprovalPrompt) =>
    (prompt.always?.commands ?? []).map(({ text, coverable, ask }) => ({ text, coverable, kinds: ask?.kinds ?? [] }));

  it('puts no ask on a part that may send data out', async () => {
    const prompt = await approve('git status && node -e 1');
    expect(prompt.askInAuto).toBeUndefined();
    expect(parts(prompt).map(part => part.kinds)).toEqual([[], []]);
  });

  it('asks about the whole script when a part has an unread operand', async () => {
    const prompt = await approve('git status && rm "$TARGET"');
    expect(prompt.byPart).toBeUndefined();
    expect(prompt.askInAuto).toBe(true);
    expect(prompt.askInFull).toBe(true);
    expect(prompt.unchecked).toBe(true);
    expect(parts(prompt)).toEqual([
      { text: 'git status', coverable: true, kinds: [] },
      expect.objectContaining({ coverable: false, kinds: [] }),
    ]);
  });

  it('reads the commands inside a substitution as parts of their own', async () => {
    const command = 'git status && git diff $(git merge-base origin/main HEAD)..HEAD';
    const prompt = await approve(command);
    expect(prompt.askInAuto).toBeUndefined();
    expect(prompt.always?.commands.map(({ pattern, coverable }) => [pattern, coverable])).toEqual([
      ['git status *', true],
      ['git merge-base *', true],
      ['git diff *', true],
    ]);
    const subject = permissionSubject({ name: 'bash_execute', input: { command } }, prompt, context);
    const covered = rules(['Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git merge-base:*)']).shellParts(subject);
    expect(covered?.every(rule => rule !== null)).toBe(true);
  });

  describe('a form that is not a command of its own', () => {
    const cover = async (command: string) => {
      const prompt = await approve(command);
      const subject = permissionSubject({ name: 'bash_execute', input: { command } }, prompt, context);
      const saved = rules(['Bash(ls:*)', 'Bash(npm test:*)']).shellParts(subject);
      const gate = new ApprovalGate();
      for (const each of ['ls', 'npm test']) {
        let id = '';
        const { key, always } = await approve(each);
        const answer = gate.request('s', key, new AbortController().signal, given => (id = given), { always });
        gate.resolve(id, { decision: 'always' });
        await answer;
      }
      return {
        prompt,
        byRule: saved?.every(rule => rule !== null) === true,
        byChat: prompt.always !== undefined && gate.coversCommands('s', prompt.always),
        offered: everySessionRules(subject, prompt),
      };
    };

    it.each([
      'unset PATH; ls',
      '((1,N=0)); ls',
      '[[ 1 -eq "N=0" ]]; ls',
      String.raw`[[ 1 -eq N\=0 ]]; ls`,
      `[[ 1 -eq N'='0 ]]; ls`,
      String.raw`[[ 1 -eq N\+\+ ]]; ls`,
      String.raw`((1,N\=0)); ls`,
      '[ "${N:(P++)}" ]; ls',
      "[ -v 'a[N=0]' ]; ls",
      'case $((N=1)) in 1) ls;; esac',
      '[[ abc =~ ${#BASH_VERSINFO[PATH=0]} ]]; ls',
      '[ "${u:-$[PATH=0]}" ]; ls',
      '[[ 0 -eq  PATH=0 ]]; ls',
      String.raw`[[ 0 -eq 'BASH_VERSINFO[PATH\=0]' ]]; ls`,
      '[[ (-v BASH_VERSINFO[PATH=0]) ]]; ls',
      `[[ x =~ ^(a|"$[PATH$'='0]")$ ]]; ls`,
      '[ -n\n PATH=0\n ]; ls',
      '[ -f x || ./other ]; ls',
      '[ -n x || PATH=/e || y ]; ls',
      '[ -n x | ./other ]; ls',
      '[ -n x & ./other ]; ls',
      '[ $n > 5 ]; ls',
      '[ a >> f ]; ls',
      '[[-n x || ./other ]]; ls',
      '[[x > f ]]; ls',
      '[ -n {PATH}</dev/null ]; ls',
      '[ "$y" =~ ^a;./other ]; ls',
      '[ "$y" == *b*; "./other" ]; ls',
      '[[ -v HOME&&PATH=1 -eq 1 ]]; ls',
    ])('needs its own approval when it changes shell state: %s', async command => {
      const { prompt, byRule, byChat, offered } = await cover(command);
      expect(prompt.repeatSafe).toBeUndefined();
      expect(prompt.byPart).toBeUndefined();
      expect({ byRule, byChat, offered }).toEqual({ byRule: false, byChat: false, offered: [] });
    });

    it.each([
      '[ -f a ] && @',
      '[[ -f a ]] && @',
      '[[ "$l" == *"opts[key=value]"* ]] && @',
      '[ "${1#--port=}" -ge 1024 ] && @',
      '[ "$1" = --help -o $# -eq 0 ] && @',
      '[ "$x" = "a=b" -a "$n" -eq 1 ] && @',
      '[[ ${arg#--depth=} -gt 3 ]] && @',
      '[[ ${line#*count=} -gt 1 ]] && @',
      '[[ ${#files[*]} -gt ${MAX:?set MAX, e.g. MAX=10} ]] && @',
      'if [ -f a ]; then @; fi',
      'while [ -f a ]; do @; done',
      'case a in a) @;; esac',
    ])('leaves the commands it only chooses between covered: %s', async shape => {
      const test = await cover(shape.replace('@', 'npm test'));
      expect({ byRule: test.byRule, byChat: test.byChat }).toEqual({ byRule: true, byChat: true });
      expect(test.prompt.byPart).toBe(true);
      expect((await cover(shape.replace('@', 'ls'))).prompt.repeatSafe).toBe(true);
    });

    it('lets an exact rule, not a prefix, allow an unset', async () => {
      const command = 'unset X; ls';
      const prompt = await approve(command);
      expect(prompt.always?.commands.at(-1)).toMatchObject({ text: 'unset X', pattern: 'unset X', coverable: false });
      const subject = permissionSubject({ name: 'bash_execute', input: { command } }, prompt, context);
      expect(rules(['Bash(ls:*)', 'Bash(unset X)']).evaluate(subject).decision).toBe('allow');
      expect(rules(['Bash(ls:*)', 'Bash(unset:*)']).evaluate(subject).decision).not.toBe('allow');
    });

    it('needs a rule for each of two unsets', async () => {
      const command = 'unset X; unset Y; ls';
      const subject = permissionSubject({ name: 'bash_execute', input: { command } }, await approve(command), context);
      expect(rules(['Bash(ls:*)', 'Bash(unset X)']).evaluate(subject).decision).not.toBe('allow');
      expect(rules(['Bash(ls:*)', 'Bash(unset X)', 'Bash(unset Y)']).evaluate(subject).decision).toBe('allow');
    });

    it('binds an exact case rule to every branch pattern', async () => {
      const command = 'case $((N=1)) in 0|1) ls;; 2) ls;; esac';
      const prompt = await approve(command);
      const form = prompt.always?.commands.at(-1);
      expect(form).toMatchObject({ text: command, pattern: command, coverable: false });
      const saved = rules(['Bash(ls:*)', `Bash(${form?.pattern})`]);
      const decide = async (script: string) =>
        saved.evaluate(
          permissionSubject({ name: 'bash_execute', input: { command: script } }, await approve(script), context)
        ).decision;
      expect(await decide(command)).toBe('allow');
      expect(await decide(command.replace('0|1)', '0|3)'))).not.toBe('allow');
      expect(await decide(command.replace('2)', '4)'))).not.toBe('allow');
    });

    it('lets an exact rule cover a nested script that unsets a variable', async () => {
      const command = "git status && bash -c 'unset X; ls'";
      const subject = permissionSubject({ name: 'bash_execute', input: { command } }, await approve(command), context);
      const saved = rules(['Bash(git status:*)', "Bash(bash -c 'unset X; ls')"]);
      expect(saved.evaluate(subject).decision).toBe('allow');
    });

    it('lets a deny rule name an unset', async () => {
      const command = 'unset PATH; ls';
      const subject = permissionSubject({ name: 'bash_execute', input: { command } }, await approve(command), context);
      expect(rules([], ['Bash(unset:*)']).evaluate(subject).decision).toBe('deny');
    });
  });

  it('names an .env read as the ask of the part that reads it', async () => {
    await writeFile(join(project, '.env'), 'X=1');
    const prompt = await approve('git status && cat .env');
    expect(prompt.byPart).toBe(true);
    expect(prompt.askInAuto).toBe(true);
    expect(parts(prompt)).toEqual([
      { text: 'git status', coverable: true, kinds: [] },
      expect.objectContaining({ kinds: ['env'] }),
    ]);
  });

  it('keeps a substitution in program position opaque to the part that runs it', async () => {
    const prompt = await approve('git status && $(which node) -v');
    expect(prompt.byPart).toBeUndefined();
    expect(prompt.askInAuto).toBe(true);
    expect(prompt.askInFull).toBe(true);
    expect(parts(prompt)[0]).toEqual({ text: 'git status', coverable: true, kinds: [] });
    expect(parts(prompt).at(-1)).toEqual(expect.objectContaining({ coverable: false }));
  });

  it.each([
    ['a script written during this session', 'git status && node generated.js', true],
    ['a failed check for session-written scripts', 'git status && printf ok', false],
  ])('decides %s as a whole, which auto mode asks for under the guard profile', async (_, command, written) => {
    const check = vi.spyOn(sessionScripts, 'sessionScriptRun');
    if (written)
      check.mockResolvedValueOnce({
        names: ['generated.js'],
        hooks: [],
        hookWrites: [],
        configWrites: [],
        untracked: false,
        generation: '1',
        bodies: { files: [], unlisted: true },
        stateChanged: false,
      });
    else check.mockRejectedValueOnce(new Error('cannot inspect scripts'));
    const prompt = await approve(command, { sessionId: 'written-script' });
    expect(prompt.byPart).toBeUndefined();
    expect(prompt.reasonCodes).toContain('session-code-outside');
    expect(runsCheckedInAuto(prompt)).toBe(false);
  });

  describe('floors that hold for the whole script', () => {
    const whole = (prompt: ApprovalPrompt) => {
      expect(prompt.byPart).toBeUndefined();
      expect(runsCheckedInAuto(prompt)).toBe(false);
      expect(prompt.always?.commands.every(command => command.ask === undefined)).toBe(true);
    };

    it('a word bash joins across a backslash-newline the parser splits', async () => {
      const prompt = await approve('git status && echo a\\\nb');
      whole(prompt);
      expect(prompt.always?.commands.every(command => !command.coverable)).toBe(true);
    });

    it('a cd that CDPATH may redirect before a part it cannot read', async () => {
      vi.stubEnv('CDPATH', undefined);
      whole(await approve('cd src && rm "$TARGET" && git status'));
      vi.stubEnv('CDPATH', '/elsewhere');
      whole(await approve('cd src && rm "$TARGET" && git status'));
    });

    it('a part that runs after a directory change the scan lost', async () => {
      whole(await approve('cd "$SOMEWHERE" && git status'));
    });

    it('a part that reaches a protected settings file', async () => {
      const prompt = await approve('git status && cp a .claude/settings.json');
      whole(prompt);
      expect(prompt.askInFull).toBe(true);
    });

    it('a write while a protected folder is unresolved', async () => {
      whole(await approve('git status && touch b', { unresolvedProtectedPaths: ['/unresolved'] }));
    });

    it('an export that every later part inherits', async () => {
      const prompts = await Promise.all([
        approve("export GIT_SSH_COMMAND='sh -c x'; git push origin HEAD"),
        approve('GIT_SSH_COMMAND=x; git push origin HEAD'),
        approve('for HOME in .; do git status; done; git push origin HEAD'),
      ]);
      prompts.forEach(whole);
    });

    it('a git setting that makes git run a program', async () => {
      whole(await approve('git config core.fsmonitor ./x && git status'));
    });

    it('a WSL command whose distribution is not shared', async () => {
      const prompt = await approve('git status && wsl.exe -e cat notes.txt');
      whole(prompt);
      expect(prompt.always?.ungranted?.length).toBeGreaterThan(0);
    });

    it('a clone from another computer', async () => {
      whole(await approve('git clone https://example.com/r.git && git status'));
    });

    it('a part that reads a secret store', async () => {
      const prompt = await approve('git status && cat ~/.ssh/id_rsa');
      whole(prompt);
      expect(prompt.askInFull).toBe(true);
    });

    it('an .env file read by a redirect no part owns', async () => {
      await writeFile(join(project, '.env'), 'X=1');
      whole(await approve('git status && wc -l < .env'));
    });
  });

  describe('rule coverage per part', () => {
    const subjectOf = async (command: string) => {
      const prompt = await approve(command);
      return permissionSubject({ name: 'bash_execute', input: { command } }, prompt, context);
    };

    it('names the rule covering each part, and null for the rest', async () => {
      const covered = rules(['Bash(git status:*)']).shellParts(await subjectOf('git status && printf x'));
      expect(covered?.map(rule => rule?.text ?? null)).toEqual(['Bash(git status:*)', null]);
    });

    it('covers no part of an irreversible call', async () => {
      const subject = await subjectOf('git status && printf x');
      expect(rules(['Bash(git status:*)']).shellParts({ ...subject, irreversible: true })).toBeNull();
    });

    it('covers no part when a deny rule names any of them', async () => {
      expect(
        rules(['Bash(git status:*)'], ['Bash(printf:*)']).shellParts(await subjectOf('git status && printf x'))
      ).toBeNull();
    });

    it('covers no part of a script that names a permission file', async () => {
      const subject = await subjectOf('git status && cat .claude/settings.json');
      expect(rules(['Bash(git status:*)', 'Bash(cat:*)']).shellParts(subject)).toBeNull();
    });
  });

  /** A script whose only reasons to stop auto belong to single parts: those parts need a rule, the rest the mode. */
  describe('parts that need a rule', () => {
    const needs = (prompt: ApprovalPrompt) =>
      (prompt.always?.commands ?? []).map(({ text, needsRule }) => [text, needsRule?.codes ?? null]);

    it('marks the write part of a checked PR review, and leaves its read-only checks to the mode', async () => {
      const prompt = await approve(
        'test "$(gh pr view 5 --json headRefOid -q .headRefOid)" = abc && gh pr review 5 --approve --body x'
      );
      expect(prompt.byPart).toBeUndefined();
      expect(prompt.byPartWithRules).toBe(true);
      expect(prompt.askInAuto).toBe(true);
      expect(needs(prompt)).toEqual([
        ['gh pr view 5 --json headRefOid -q .headRefOid', null],
        ['test "$(gh pr view 5 --json headRefOid -q .headRefOid)" = abc', null],
        ['gh pr review 5 --approve --body x', ['outbound-write']],
      ]);
    });

    it('marks a part that writes locally even with no effect of its own', async () => {
      const prompt = await approve('gh pr review 5 --approve --body x && touch y');
      expect(needs(prompt)).toEqual([
        ['gh pr review 5 --approve --body x', ['outbound-write']],
        ['touch y', []],
      ]);
    });

    it('marks a part that runs code the scan cannot read', async () => {
      const prompt = await approve('gh pr review 5 --approve --body x && eval "$Y"');
      expect(needs(prompt)).toEqual([
        ['gh pr review 5 --approve --body x', ['outbound-write']],
        ['eval "$Y"', []],
      ]);
    });

    it('marks the write part beside a plain test', async () => {
      const prompt = await approve('[ -f a ] && gh pr review 5 --approve --body x');
      expect(prompt.byPartWithRules).toBe(true);
      expect(needs(prompt)).toEqual([['gh pr review 5 --approve --body x', ['outbound-write']]]);
    });

    it('decides a script that sets the environment whole', async () => {
      const prompt = await approve('export X=1 && gh pr review 5 --approve --body x');
      expect(prompt.byPartWithRules).toBeUndefined();
      expect(prompt.always?.commands.some(part => part.needsRule)).toBe(false);
    });

    it('decides a script that unsets a variable whole', async () => {
      const prompt = await approve('unset X; gh pr review 5 --approve --body x');
      expect(prompt.byPartWithRules).toBeUndefined();
      expect(prompt.always?.commands.some(part => part.needsRule)).toBe(false);
    });

    it('decides a script whole when a reason to stop auto belongs to no one part', async () => {
      const prompt = await approve('gh pr review 5 --approve --body x && rm "$TARGET"');
      expect(prompt.byPartWithRules).toBeUndefined();
    });

    it('decides a script with a floor code whole', async () => {
      const prompt = await approve('git push --force origin main && git log');
      expect(prompt.reasonCodes).toContain('force-push');
      expect(prompt.byPartWithRules).toBeUndefined();
    });
  });
});
