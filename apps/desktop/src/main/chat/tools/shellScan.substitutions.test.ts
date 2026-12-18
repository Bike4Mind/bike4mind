import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hardFloor } from '../permissions/hardFloor';
import { runsCheckedInAuto, runsCheckedInFull } from './shellApproval.testHelper';
import { scanShell } from './shellScan';
import { shellApproval } from './shellTools';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

describe('shell scan following substitutions, loops and temp files', () => {
  let base: string;
  let project: string;
  let protectedFolder: string;

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-shell-substitutions-')));
    project = join(base, 'project');
    protectedFolder = join(base, 'protected');
    await mkdir(join(project, 'src'), { recursive: true });
    await mkdir(protectedFolder);
    await writeFile(join(project, 'src', 'a.ts'), 'export const a = 1;\n');
    await writeFile(join(project, 'src', 'b.ts'), 'export const b = 2;\n');
    await writeFile(join(project, 'list.txt'), 'src/a.ts\n');
    // A tracked name bash would glob when it splits an unquoted substitution.
    await mkdir(join(project, 'odd'));
    await writeFile(join(project, 'odd', 'a*.ts'), 'export const odd = 3;\n');
    await writeFile(join(protectedFolder, 'value'), 'value');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
        cwd: project,
        stdio: 'pipe',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@t.invalid',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@t.invalid',
        },
      });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-qm', 'first');
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const approve = (command: string) =>
    shellApproval(
      'bash_execute',
      { command, cwd: project },
      {
        roots: [project],
        workingDirectory: project,
        signal: new AbortController().signal,
        protectedPaths: [protectedFolder],
        uncoverablePaths: [protectedFolder],
      }
    );

  /** Whether `command` runs, as one the scan followed, unasked in auto and in full mode. */
  const decide = async (command: string): Promise<{ auto: boolean; full: boolean }> => {
    const approval = await approve(command);
    return { auto: runsCheckedInAuto(approval), full: runsCheckedInFull(approval) };
  };

  describe('command substitution', () => {
    it.each([
      `wc -l $(git ls-files 'src/*.ts')`,
      'wc -l `git ls-files src`',
      `wc -l "$(git ls-files src | head -1)"`,
      `grep -n export $(git ls-files src)`,
      `cat $(find src -name '*.ts')`,
      `wc -l $(git diff --name-only HEAD -- src)`,
    ])('follows a lister feeding a reader: %s', async command => {
      expect(await decide(command)).toEqual({ auto: true, full: true });
    });

    it.each([`rm $(git ls-files src)`, `chmod 600 $(git ls-files src)`, `cp $(git ls-files src) /dev/null`])(
      'still asks when the listed names are written: %s',
      async command => {
        expect((await decide(command)).auto).toBe(false);
      }
    );

    it.each([
      `wc -l $(cat list.txt)`,
      `cat $(echo ../protected/value)`,
      `wc -l $(node -e 'console.log(1)')`,
      `wc -l $(git ls-files $(cat list.txt))`,
      `wc -l $(git ls-files src; cat list.txt)`,
      `wc -l $(cd .. && git ls-files)`,
      `wc -l $(git ls-files -z src)`,
      `git ls-files -z src | while read f; do wc -l "$f"; done`,
      `IFS=/; cat $(find src)`,
    ])('still asks when the substitution is not a lister it can follow: %s', async command => {
      expect((await decide(command)).auto).toBe(false);
    });

    it('still asks when the lister reaches a protected folder', async () => {
      const command = `cat $(find ../protected -type f)`;
      expect((await decide(command)).auto).toBe(false);
    });

    it('still asks when something else in the script may change what the lister prints', async () => {
      expect((await decide(`touch src/c.ts; wc -l $(git ls-files src)`)).auto).toBe(false);
    });

    it.each([
      `echo "ahead of origin/main: $(git rev-list --count HEAD)"`,
      `printf '%s/%s\\n' "$(git rev-parse --abbrev-ref HEAD)" done`,
    ])('follows a substitution only printed: %s', async command => {
      expect(await decide(command)).toEqual({ auto: true, full: true });
    });

    it('follows printf without -v, which only prints its operands', async () => {
      expect(await decide(`printf '%s\\n' "$(git rev-parse --git-dir)/x"`)).toEqual({ auto: true, full: true });
    });

    it.each([
      `echo "$(git rev-parse HEAD)" > ../protected/value`,
      `echo "x/$(cat ../protected/value)"`,
      `printf -v x '%s' "$(git rev-parse --git-dir)/x"`,
    ])('still asks for what printing cannot cover: %s', async command => {
      expect((await decide(command)).auto).toBe(false);
    });
  });

  describe('process substitution', () => {
    it.each([`diff <(git show HEAD:src/a.ts) src/a.ts`, `comm -12 <(git ls-files src | sort) <(sort list.txt)`])(
      'follows a process substitution read as a file: %s',
      async command => {
        expect(await decide(command)).toEqual({ auto: true, full: true });
      }
    );

    it.each([`diff <(cat ../protected/value) src/a.ts`, `diff <(cat $(cat list.txt)) src/a.ts`])(
      'still asks when the substituted command does: %s',
      async command => {
        expect((await decide(command)).auto).toBe(false);
      }
    );
  });

  describe('names bash would glob', () => {
    it.each([
      `cat $(git ls-files odd)`,
      `f=$(git ls-files odd); cat $f`,
      `for f in $(git ls-files odd); do cat "$f"; done`,
      `git ls-files odd | while read f; do cat $f; done`,
      `find odd -type f | while read f; do cat $f; done`,
    ])('still asks when a listed name holds a glob character: %s', async command => {
      expect((await decide(command)).auto).toBe(false);
    });
  });

  describe('loops', () => {
    it.each([
      `for f in $(git ls-files src); do wc -l "$f"; done`,
      `git ls-files src | while read -r f; do wc -l "$f"; done`,
      `while read f; do wc -l "$f"; done < <(git ls-files src)`,
      `for f in $(git ls-files src); do for g in $(git ls-files src); do diff "$f" "$g"; done; done`,
    ])('follows a loop over listed names that only reads: %s', async command => {
      expect(await decide(command)).toEqual({ auto: true, full: true });
    });

    it.each([
      `for f in $(git ls-files src); do rm "$f"; done`,
      `git ls-files src | while read f; do echo x > "$f"; done`,
      `while read f; do cat "$f"; done < list.txt`,
      `cat list.txt | while read f; do wc -l "$f"; done`,
      `for f in $(git ls-files src); do f=../protected/value; cat "$f"; done`,
      `for f in $(cat list.txt); do wc -l "$f"; done`,
      `find src | while read f; do cat "$f"; ln -sf ../../protected/value src/z; done`,
      `IFS=/; for f in $(git ls-files src); do cat "$f"; done`,
      `for f in ~; do cat "$f/.ssh/id_rsa"; done`,
      `for f in "$HOME"; do echo x > "$f/.bashrc"; done`,
    ])('still asks when a loop writes listed names or reads names it cannot follow: %s', async command => {
      expect((await decide(command)).auto).toBe(false);
    });

    it('still holds a floor command inside a followed loop', async () => {
      const command = `for f in $(git ls-files src); do git push --force origin main; done`;
      const approval = await approve(command);
      expect(hardFloor(approval, command).kind).not.toBe('pass');
    });
  });

  describe('variables set from a substitution', () => {
    it.each([
      `f=$(git ls-files src | head -1); wc -l "$f"`,
      `f=$(git ls-files src | head -1) && cat $f`,
      `n=$(grep -n export src/a.ts | head -1 | cut -d: -f1); sed -n "$((n-3)),$((n+40))p" src/a.ts`,
      `n=$(grep -n export src/a.ts | cut -d: -f1 | head -1); sed -n "\${n},+5p" src/a.ts`,
    ])('follows a variable set from a followed substitution: %s', async command => {
      expect(await decide(command)).toEqual({ auto: true, full: true });
    });

    it.each([
      `f=$(git ls-files src | head -1); rm "$f"`,
      `f=$(cat list.txt); cat "$f"`,
      `f=$(git ls-files src | head -1); f=../protected/value; cat "$f"`,
      `n=$(cat list.txt); sed -n "\${n}p" src/a.ts`,
      `n=$(grep -n export src/*.ts | head -1 | cut -d: -f1); sed -n "\${n}p" src/a.ts`,
      `n=$(grep -rn export src | head -1 | cut -d: -f1); sed -n "\${n}p" src/a.ts`,
      `n=$(grep -n export src/a.ts | head -1 | cut -d: -f2); sed -n "\${n}p" src/a.ts`,
      `n=$(grep -n export src/a.ts | head -1 | cut -d: -f1); sed -n "\${n}w ../protected/value" src/a.ts`,
      `n=$(grep -n export src/a.ts | head -1 | cut -d: -f1); sed -n "$n,$((n+m))p" src/a.ts`,
      `n=$(grep -n export src/a.ts | head -1 | cut -d: -f1); sed -n "$((n/2))p" src/a.ts`,
    ])('still asks when the value is not one it can follow: %s', async command => {
      expect((await decide(command)).auto).toBe(false);
    });
  });

  describe('variables set to a literal', () => {
    it('follows a write under a folder named by a literal variable', async () => {
      expect(await decide(`d=src; echo x > "$d/z"`)).toEqual({ auto: true, full: true });
    });

    it.each([
      `d=.claude; echo x > "$d/settings.json"`,
      `d=../protected; echo x > "$d/value"`,
      `d=src; echo x > "$d"/*.ts`,
    ])('still asks when the write lands somewhere guarded: %s', async command => {
      expect((await decide(command)).auto).toBe(false);
    });
  });

  describe('mktemp', () => {
    it.each([
      `tmp=$(mktemp) && git diff > "$tmp" && wc -l "$tmp"`,
      `tmp=$(mktemp -d) && git diff > "$tmp/patch" && wc -l "$tmp/patch" && rm -rf "$tmp"`,
      `out=$(mktemp -t review) && git log -1 > $out && cat $out`,
    ])('follows writes to a fresh temp file in the && chain mktemp opens: %s', async command => {
      expect(await decide(command)).toEqual({ auto: true, full: true });
    });

    it.each([
      `tmp=$(mktemp -p ../protected) && echo x > "$tmp"`,
      `tmp=$(mktemp ../protected/x.XXXX) && echo x > "$tmp"`,
      `tmp=$(mktemp -u) && echo x > "$tmp"`,
      `tmp=$(mktemp); tmp=../protected/value; echo x > "$tmp"`,
      `TMPDIR=../protected; tmp=$(mktemp) && echo x > "$tmp"`,
      `true && tmp=$(mktemp); echo x > "$tmp"`,
      `tmp=$(mktemp -d); echo x > "$tmp/patch"`,
      `tmp=$(mktemp -d) || echo x > "$tmp/patch"`,
      `tmp=$(mktemp -d) && git diff > "$tmp/patch"; rm -rf "$tmp"/*`,
      `tmp=$(mktemp -d) && echo x > "$tmp/../../../../../../../../../../tmp/x"`,
      `tmp=$(mktemp) && cp src/a.ts "$tmp"/../../x`,
      `tmp=$(mktemp -d) && cd "$tmp" && echo x > ../../y`,
    ])(
      'still asks when the temp file may land elsewhere, as an empty name after a failed mktemp does: %s',
      async command => {
        expect((await decide(command)).auto).toBe(false);
      }
    );

    it('records the temp write in the temp folder, not the project', async () => {
      const scan = await scanShell(`tmp=$(mktemp) && git diff > "$tmp"`, project, [project]);
      expect(scan?.unread).toBeUndefined();
      expect(scan?.directories).toEqual([]);
    });
  });
});
