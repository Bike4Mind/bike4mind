import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shellApproval } from '../tools/shellTools';
import type { ToolContext } from '../tools/types';
import { hardFloor, unreadShellFloor } from './hardFloor';

// Words bash rewrites into the default branch. `[` and `?` do so when a file named like the branch exists.
const REWRITTEN_TO_MAIN = [
  'git push --force origin {main,}',
  'git push --force origin {main,x}',
  'git push --force origin ma[i]n',
  'git push --force origin ma?n',
  'git push --force origin mai*',
  'git push --force origin +{main,}',
  'git push origin +{main,}',
  'git push origin {+main,}',
  'git push {-f,} origin main{,}',
  'git push --force origin HEAD:{main,}',
  'git push -f origin {main,x}',
  'git push -f origin ma?n',
  'git push -f origin feature-x {main,}',
  'git push -f {origin,main}',
  'git push --force-with-lease origin {main,}',
  'git push --force-with-lease=main origin ma[i]n',
  'git push -f origin m{a,a}in',
  'git push -f origin ma\\i{n,}',
  "git push -f origin 'ma'{in,}",
  'git push --force origin {main,} > push.log 2>&1',
  'git push -{f,f} origin main',
  'git push origin {main,-f}',
  'git push -f origin ma""in',
  'git push -f origin ma\\in',
  "git push -f origin 'ma'in",
  'git push -f origin HEAD:"ma"\'in\'',
  "eval 'git push -f origin ma?n'",
];

// Words the text cannot be read from as written: braces, `$'...'` and backslashes, wherever they sit in the push.
const UNREADABLE = [
  'git push {,}-f origin main',
  'git push {a,}-f origin main',
  'git push {,}--force origin main',
  'git push origin {,}+main',
  'git push origin ""{,}+main',
  "git push origin $'+main'",
  "git push origin $'\\x2bmain'",
  "git push $'-f' origin main",
  'git push -f origin ma\\\nin',
  'git push --for\\\nce origin main',
  'git pu\\\nsh -f origin main',
  'git push -\\\nf origin main',
  'git {push,-f} origin main',
  'git push --force origin ma\\?n',
];

// A variable that carries the sign itself, so the push may be forced although no force option is written.
const SIGNED_VARIABLE = [
  'git push origin ${x:-+main}',
  'git push origin $e+main',
  'git push origin +$b',
  'git push -$f origin main',
  'git push origin "$e+main"',
];

// Words whose value the text does not show.
const UNKNOWN = [
  'git push -f origin ~main',
  'git push -f origin $BRANCH',
  'git push -f origin ma`echo in`',
  "git push -f origin $'ma\\x69n'",
  'git push -f $REMOTE feature-x',
];

const LITERAL = [
  'git push --force origin feature-x',
  "git push --force origin 'ma?n'",
  'git push --force origin "{main,}"',
  'git push -f origin feature-x > ~/push.log 2>&1',
  'git push -f origin feature-x 2>&1 | tail -5',
  'git push -f origin feature-x # not {main,}',
  "git -c 'alias.x=y' push -f origin feature-x",
  'git push',
  'git push -u origin feature/x',
  'git push origin "$BRANCH"',
  'git push -u origin $(git branch --show-current)',
  'git push origin $b',
  'git push origin "feature"',
  'git push \\\n  --force origin feature-x',
  'git commit -m "a {b,c} \\\\n" && git push',
  "git push -f origin 'feature-x'",
];

// Read by the floor from the text only: the shell tool refuses a second-shell wrapper before it asks.
const WRAPPED = ["bash -c 'git push -f origin {main,}'", "sh -c 'git push -f origin ma?n'"];

const BASHES = ['/bin/bash', 'bash'];

/** The arguments `git` receives from a real bash, with `git` replaced by a function that only prints them. */
function argumentsFromBash(bash: string, command: string, cwd: string): string[] {
  const script = `git() { printf '%s\\n' "$@"; }\nexport -f git\n${command}`;
  return execFileSync(bash, ['-c', script], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\n')
    .filter(Boolean);
}

describe('force-push floor reads push arguments as bash will', () => {
  let root: string;
  let context: ToolContext;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-force-push-words-')));
    await writeFile(join(root, 'main'), '', 'utf8');
    context = { roots: [root], signal: new AbortController().signal, protectedPaths: [] };
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const asksForForcePush = async (command: string): Promise<boolean> => {
    const verdict = hardFloor(await shellApproval('bash_execute', { command, cwd: root }, context), command);
    return verdict.kind === 'ask' && verdict.stops.some(([code]) => code === 'force-push');
  };

  const textFloorAsks = (command: string): boolean =>
    unreadShellFloor(command, { roots: [root], cwd: root }).some(([code]) => code === 'force-push');

  it.each([...REWRITTEN_TO_MAIN, ...UNREADABLE, ...UNKNOWN, 'git push origin {main,}'])(
    'asks for %s',
    async command => {
      expect(await asksForForcePush(command)).toBe(true);
    }
  );

  it.each([...REWRITTEN_TO_MAIN, ...UNREADABLE, ...SIGNED_VARIABLE, ...WRAPPED])(
    'asks from the text alone for %s',
    command => {
      expect(textFloorAsks(command)).toBe(true);
    }
  );

  it('does not ask from the text alone for a quoted search pattern', () => {
    expect(textFloorAsks("grep -n 'first\\|git init\\|execFile' notes.txt")).toBe(false);
  });

  it.each(LITERAL)('does not ask for %s', async command => {
    expect(await asksForForcePush(command)).toBe(false);
  });

  describe.each(BASHES)('in %s', bash => {
    it.each(REWRITTEN_TO_MAIN.filter(command => command.startsWith('git ') && !command.includes('>')))(
      'reaches main with %s',
      command => {
        const args = argumentsFromBash(bash, command, root);
        expect(args.some(argument => /(^|[+:])main$/.test(argument))).toBe(true);
      }
    );

    it.each(UNREADABLE.filter(command => !command.includes('ma\\?n')))('reaches main with %j', command => {
      const args = argumentsFromBash(bash, command, root);
      expect(args.some(argument => /(^|[+:])main$/.test(argument))).toBe(true);
    });

    it.each(["git push --force origin 'ma?n'", 'git push --force origin "{main,}"'])(
      'keeps quoted text in %s',
      command => {
        expect(argumentsFromBash(bash, command, root).at(-1)).toMatch(/^(ma\?n|\{main,\})$/);
      }
    );
  });
});
