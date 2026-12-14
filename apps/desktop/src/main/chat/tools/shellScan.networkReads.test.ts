import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runsCheckedInAuto, runsCheckedInFull } from './shellApproval.testHelper';
import { shellApproval } from './shellTools';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

describe('shell scan following read-only GitHub calls in loops and captures', () => {
  let base: string;
  let project: string;
  let protectedFolder: string;

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-shell-network-reads-')));
    project = join(base, 'project');
    protectedFolder = join(base, 'protected');
    await mkdir(join(project, 'src'), { recursive: true });
    await mkdir(protectedFolder);
    await writeFile(join(project, 'src', 'a.ts'), 'export const a = 1;\n');
    await writeFile(join(project, 'list.txt'), '1\n');
    await writeFile(join(protectedFolder, 'value'), 'value');
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: project, stdio: 'pipe' });
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  /** Whether `command` runs, as one the scan followed, unasked in auto and in full mode. */
  const decide = async (command: string): Promise<{ auto: boolean; full: boolean }> => {
    const approval = await shellApproval(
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
    return { auto: runsCheckedInAuto(approval), full: runsCheckedInFull(approval) };
  };

  describe('values captured from a GitHub read', () => {
    it.each([
      `sha=$(gh pr view 12 --repo o/r --json headRefOid --jq .headRefOid); gh api "repos/o/r/commits/$sha/check-runs" --jq '.check_runs[].name'`,
      `for n in 1 2; do sha=$(gh pr view $n --repo o/r --json headRefOid --jq .headRefOid); echo "--- #$n"; gh api "repos/o/r/commits/$sha/check-runs"; gh run list --repo o/r --commit $sha --limit 5; done`,
      `sha=$(gh pr view 12 --repo o/r --json commits --jq '.commits[].oid' | tail -1); gh api "repos/o/r/commits/$sha"`,
      `gh api "repos/o/r/commits/$(gh pr view 12 --repo o/r --json headRefOid --jq .headRefOid)/status"`,
      `test "$(gh pr view 12 --repo o/r --json headRefOid --jq .headRefOid)" = abc123 || { echo HEAD_MOVED; exit 1; }`,
      `id=$(gh run list --repo o/r --branch b --limit 1 --json databaseId --jq '.[0].databaseId'); gh run view "$id" --repo o/r --json jobs`,
      `gh api "repos/o/r/commits/$(gh pr view "$(gh pr list --repo o/r --json number --jq '.[0].number')" --repo o/r --json headRefOid --jq .headRefOid)"`,
    ])('follows a value a GitHub read printed into another GitHub read: %s', async command => {
      expect(await decide(command)).toEqual({ auto: true, full: true });
    });

    it.each([
      `x=$(cat list.txt); gh api "repos/o/r/issues/$x"`,
      `gh api "repos/o/r/contents/$(cat list.txt)"`,
      `sha=$(gh pr view 1 --json headRefOid --jq .headRefOid | cat list.txt); gh api "repos/o/r/commits/$sha"`,
      `sha=$(gh pr view 1 --json headRefOid --jq .headRefOid); sha=$(cat list.txt); gh api "repos/o/r/commits/$sha"`,
      `gh api "repos/o/r/commits/$(gh pr view 1 --json headRefOid --jq .headRefOid; cat list.txt)"`,
      `gh api "repos/o/r/commits/$sha"; sha=$(gh pr view 1 --json headRefOid --jq .headRefOid)`,
      `gh api "repos/o/r/$(gh pr view "$(cat list.txt)" --json title --jq .title)"`,
      `sha=$(gh pr view "$(cat list.txt)" --json headRefOid --jq .headRefOid); gh api "repos/o/r/commits/$sha"`,
    ])('still asks when the value may come from somewhere else: %s', async command => {
      expect((await decide(command)).auto).toBe(false);
    });

    it.each([
      `false && K=$(gh pr view 1 --json x --jq .x); gh api "repos/o/r/issues/$K"`,
      `(K=$(gh pr view 1 --json x --jq .x)); gh api "repos/o/r/issues/$K"`,
      `true | K=$(gh pr view 1 --json x --jq .x); gh api "repos/o/r/issues/$K"`,
      `f() { K=$(gh pr view 1 --json x --jq .x); }; gh api "repos/o/r/issues/$K"`,
      `if false; then K=$(gh pr view 1 --json x --jq .x); fi; gh api "repos/o/r/issues/$K"`,
      `K=$(gh pr view 1 --json x --jq .x) & gh api "repos/o/r/issues/$K"`,
      `K=$(gh pr view 1 --json x --jq .x) && true & gh api "repos/o/r/issues/$K"`,
      `for n in 1; do K=$(gh pr view $n --json x --jq .x); done; gh api "repos/o/r/issues/$K"`,
      `for K in $(gh api repos/o/r/rulesets --jq '.[].id'); do :; done; gh api "repos/o/r/rulesets/$K"`,
    ])('still asks when the capture may not run before the use: %s', async command => {
      expect((await decide(command)).auto).toBe(false);
    });

    it.each([
      `sha=$(gh pr view 1 --json headRefOid --jq .headRefOid); gh api repos/o/r/commits/$sha`,
      `gh api repos/o/r/commits/$(gh pr view 1 --json headRefOid --jq .headRefOid)`,
      `sha=$(gh pr view 1 --json headRefOid --jq .headRefOid); gh 'api' "$sha/check-runs"`,
      `gh api repos/o/r/issues/1/comments "$(gh pr view 1 --repo o/r --json title --jq .title)"`,
      `gh api repos/o/r/issues/1/comments $(gh pr view 1 --repo o/r --json title --jq .title)`,
      `gh api repos/o/r/issues/1/comments "-F$(gh pr view 1 --repo o/r --json title --jq .title)"`,
      `t=$(gh pr view 1 --repo o/r --json title --jq .title); gh api "$t"`,
      `gh api repos/o/r/issues/1/comments -t -b "$(gh pr view 1 --repo o/r --json title --jq .title)"`,
    ])('still asks when bash may split the value or read it as an option of gh api: %s', async command => {
      expect((await decide(command)).auto).toBe(false);
    });

    it.each([
      `sha=$(gh pr view 1 --json headRefOid --jq .headRefOid); gh api -X POST "repos/o/r/statuses/$sha" -f state=success`,
      `for id in $(gh api repos/o/r/rulesets --jq '.[].id'); do gh api -X DELETE "repos/o/r/rulesets/$id"; done`,
      `sha=$(gh pr view 1 --json headRefOid --jq .headRefOid); echo x > "$sha"`,
      `sha=$(gh pr view 1 --json headRefOid --jq .headRefOid); cat "src/$sha"`,
      `sha=$(gh pr view 1 --json headRefOid --jq .headRefOid); git fetch origin "$sha"`,
    ])('still asks when the value reaches anything but a GitHub read: %s', async command => {
      expect((await decide(command)).auto).toBe(false);
    });
  });

  describe('read-only gh calls inside command substitutions and pipes', () => {
    const reads = [
      'gh pr view 1 --repo o/r --json title --jq .title',
      'gh pr checks 1 --repo o/r',
      'gh run view 1 --repo o/r --json jobs',
    ];

    it.each(reads)('resolves the substitution as it does the bare call: %s', async read => {
      const bare = await decide(read);
      expect(bare).toEqual({ auto: true, full: true });
      expect(await decide(`echo "$(${read})"`)).toEqual(bare);
      expect(await decide(`out=$(${read}); echo "$out"`)).toEqual(bare);
    });

    it.each(reads.flatMap(read => [`jq -r .`, `awk '{print $1}'`].map(filter => [read, filter] as const)))(
      'resolves the call piped to jq or awk, bare or in a substitution: %s | %s',
      async (read, filter) => {
        expect(await decide(`${read} | ${filter}`)).toEqual({ auto: true, full: true });
        expect(await decide(`echo "$(${read} | ${filter})"`)).toEqual({ auto: true, full: true });
        expect(await decide(`out=$(${read} 2>&1 | ${filter}); echo "$out"`)).toEqual({ auto: true, full: true });
      }
    );

    it.each([
      `echo "$(gh api -X DELETE repos/o/r/rulesets/1)"`,
      `echo "$(gh api -X PUT repos/o/r/subscription)"`,
      `echo "$(gh api -X DELETE repos/o/r/rulesets/1 | jq .)"`,
      `out=$(gh api -X PUT repos/o/r/subscription | awk '{print $1}'); echo "$out"`,
    ])('still asks for a gh api write in a substitution: %s', async command => {
      expect((await decide(command)).auto).toBe(false);
    });

    it.each([
      'gh pr comment 1 --repo o/r --body hi',
      'gh issue create --repo o/r --title t --body b',
      'gh api repos/o/r/issues -f title=t',
      'gh repo clone o/r',
    ])('decides a body-carrying call or a clone the same in a substitution as bare: %s', async command => {
      expect(await decide(`echo "$(${command})"`)).toEqual(await decide(command));
      expect(await decide(`echo "$(${command} | jq .)"`)).toEqual(await decide(`${command} | jq .`));
    });
  });

  describe('loops over what a GitHub read prints', () => {
    it('follows a nested loop over literal words', async () => {
      const command = `for r in o/a o/b; do for n in 1 2; do gh api repos/$r/issues/$n --jq .state; done; done`;
      expect(await decide(command)).toEqual({ auto: true, full: true });
    });

    it.each([
      `for id in $(gh api repos/o/r/rulesets --jq '.[].id'); do gh api "repos/o/r/rulesets/$id"; done`,
      `for r in o/a o/b; do echo "== $r"; for id in $(gh api repos/$r/rulesets --jq '.[].id'); do gh api "repos/$r/rulesets/$id" --jq '{name,enforcement}'; done; done`,
      `for x in $(gh api repos/o/r/contents --jq '.[].name'); do gh api "repos/o/r/contents/$x"; done`,
      `for n in $(gh pr list --repo o/r --json number --jq '.[].number'); do gh pr checks $n --repo o/r; done`,
    ])('follows a loop over GitHub output that only reads from GitHub: %s', async command => {
      expect(await decide(command)).toEqual({ auto: true, full: true });
    });

    it.each([
      `for id in $(gh api repos/o/r/rulesets --jq '.[].id'); do id=../x; gh api repos/o/r/rulesets/$id; done`,
      `IFS=/; for id in $(gh api repos/o/r/rulesets --jq '.[].id'); do gh api repos/o/r/rulesets/$id; done`,
      `for id in $(gh api repos/o/r/rulesets --jq '.[].id'); do cat "src/$id"; done`,
      `for id in $(gh api repos/o/r/rulesets --jq '.[].id') extra; do gh api repos/o/r/rulesets/$id; done`,
      `for x in $(gh api repos/o/r/contents --jq '.[].name'); do gh api repos/o/r/contents/$x; done`,
    ])(
      'still asks when the loop variable may hold something else, reaches a file or is unquoted in gh api: %s',
      async command => {
        expect((await decide(command)).auto).toBe(false);
      }
    );
  });

  describe('git network reads in loops', () => {
    it.each([
      `for b in main dev; do git ls-remote --heads origin $b; done`,
      `for n in 1 2; do git fetch -q origin "pull/$n/head"; done`,
    ])('follows a git fetch or ls-remote over literal words: %s', async command => {
      expect(await decide(command)).toEqual({ auto: true, full: true });
    });
  });

  describe('jq filters in GitHub reads', () => {
    it.each([
      `for n in 1 2; do echo "== #$n"; gh api repos/o/r/pulls/$n/reviews --jq '[.[] | select(.user.login=="someone") | {state}] | last'; done`,
      `gh pr view 1 --repo o/r --json reviews --jq '{decision, latest:[.reviews[]|select(.state=="APPROVED")|{author:.author.login,commit:.commit.oid[0:10]}]}'`,
    ])('reads a jq filter as text, not as shell words or a path: %s', async command => {
      expect(await decide(command)).toEqual({ auto: true, full: true });
    });

    it.each([
      `for n in 1 2; do echo "it's"; read n; echo 'x'; gh api repos/o/r/issues/$n; done`,
      `for n in 1 2; do echo 'select'; n=../x; gh api repos/o/r/issues/$n; done`,
      `for n in 1 2; do for n in $(cat list.txt); do gh api repos/o/r/issues/$n/events; done; done`,
    ])('still sees what a loop body runs outside its quoted text: %s', async command => {
      expect((await decide(command)).auto).toBe(false);
    });
  });
});
