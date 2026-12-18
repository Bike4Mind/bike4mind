import { execFileSync } from 'node:child_process';
import type { ProtectedRoot } from '../permissions/protectedPlaces';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { permissionProtectedLocations } from '../protectedLocations';
import { compileRule, parseRule, PermissionRuleSet, type CompiledRule } from '../permissions/rules';
import { resolveSubject } from '../permissions/resolveSubject';
import { permissionSubject } from '../permissions/subject';
import { runsCheckedInAuto, runsCheckedInFull } from './shellApproval.testHelper';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { memoizedExecFile } = await import('./execFileMemo.testHelper');
  return { ...actual, execFile: memoizedExecFile(actual.execFile) };
});
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

// Each row's cells: a rule `Bash(<program>:*)` covers it, then auto mode, auto mode with a session, full mode (r runs, a asks).
// A form that discards uncommitted changes stops auto for the judge (permissions/shellEffects.ts).
const ROWS: [string, string, string][] = [
  ['git status', '', 'rrrr'],
  ['git status --short', '', 'rrrr'],
  ['git status -sb', '', 'rrrr'],
  ['git status --porcelain', '', 'rrrr'],
  ['git status', 'src', 'rrrr'],
  ['git diff', '', 'rrrr'],
  ['git diff --stat', '', 'rrrr'],
  ['git diff --cached', '', 'rrrr'],
  ['git diff --staged --name-only', '', 'rrrr'],
  ['git diff HEAD~1', '', 'rrrr'],
  ['git diff main...HEAD', '', 'rrrr'],
  ['git diff origin/main -- src/a.ts', '', 'rrrr'],
  ['git diff --name-status main', '', 'rrrr'],
  ['git diff -U0 a.ts', '', 'rrrr'],
  ['git diff --word-diff', '', 'rrrr'],
  ['git diff --no-color HEAD -- a.ts', '', 'rrrr'],
  ['git diff -- a.ts', 'src', 'rrrr'],
  ['git log', '', 'rrrr'],
  ['git log --oneline -10', '', 'rrrr'],
  ['git log --oneline -n 5', '', 'rrrr'],
  ['git log -1 --format=%H', '', 'rrrr'],
  ["git log --format='%h %s' -5", '', 'rrrr'],
  ["git log --pretty=format:'%h %an %s' -3", '', 'rrrr'],
  ['git log --graph --oneline --all -20', '', 'rrrr'],
  ['git log --stat -3', '', 'rrrr'],
  ['git log -p -2 -- src/a.ts', '', 'rrrr'],
  ['git log main..HEAD --oneline', '', 'rrrr'],
  ["git log --since='2 weeks ago' --oneline", '', 'rrrr'],
  ['git log --grep=fix --oneline', '', 'rrrr'],
  ['git log -S parse --oneline', '', 'rrrr'],
  ['git log --follow -- a.ts', '', 'rrrr'],
  ['git log --oneline | head -5', '', 'rrrr'],
  ['git log --oneline -5 2>&1', '', 'rrrr'],
  ['git show', '', 'rrrr'],
  ['git show HEAD', '', 'rrrr'],
  ['git show --stat HEAD', '', 'rrrr'],
  ['git show HEAD:a.ts', '', 'rrrr'],
  ['git show --name-only HEAD~1', '', 'rrrr'],
  ['git show v1', '', 'rrrr'],
  ['git branch', '', 'rrrr'],
  ['git branch -a', '', 'rrrr'],
  ['git branch -vv', '', 'rrrr'],
  ['git branch --show-current', '', 'rrrr'],
  ['git branch -r', '', 'rrrr'],
  ['git branch --merged main', '', 'rrrr'],
  ['git branch --contains HEAD', '', 'rrrr'],
  ['git tag', '', 'rrrr'],
  ["git tag -l 'v*'", '', 'rrrr'],
  ['git tag --sort=-creatordate', '', 'rrrr'],
  ['git remote -v', '', 'rrrr'],
  ['git remote get-url origin', '', 'rrrr'],
  ['git remote show origin', '', 'rrrr'],
  ['git rev-parse HEAD', '', 'rrrr'],
  ['git rev-parse --abbrev-ref HEAD', '', 'rrrr'],
  ['git rev-parse --show-toplevel', '', 'rrrr'],
  ['git rev-parse --short HEAD', '', 'rrrr'],
  ['git rev-list --count HEAD', '', 'rrrr'],
  ['git rev-list --left-right --count origin/main...HEAD', '', 'rrrr'],
  ['git merge-base HEAD origin/main', '', 'rrrr'],
  ['git ls-files', '', 'rrrr'],
  ['git ls-files --others --exclude-standard', '', 'rrrr'],
  ['git ls-files -m', '', 'rrrr'],
  ['git ls-tree -r HEAD --name-only', '', 'rrrr'],
  ['git cat-file -p HEAD', '', 'rrrr'],
  ['git cat-file -t HEAD', '', 'rrrr'],
  ['git blame a.ts', '', 'rrrr'],
  ['git blame -L 1,10 src/a.ts', '', 'rrrr'],
  ['git describe --tags', '', 'rrrr'],
  ['git describe --always --dirty', '', 'rrrr'],
  ['git shortlog -sn', '', 'rrrr'],
  ["git for-each-ref --format='%(refname:short)' refs/heads", '', 'rrrr'],
  ['git show-ref --tags', '', 'rrrr'],
  ['git check-ignore -v dist/x.js', '', 'rrrr'],
  ['git grep -n parse', '', 'rrrr'],
  ['git grep -n parse -- src', '', 'rrrr'],
  ["git grep -l TODO -- '*.ts'", '', 'rrrr'],
  ['git grep -i parse src', '', 'rrrr'],
  ['git config --get user.email', '', 'rrrr'],
  ['git config user.name', '', 'rrrr'],
  ['git config --list', '', 'rrrr'],
  ['git config --get remote.origin.url', '', 'rrrr'],
  ['git stash list', '', 'rrrr'],
  ['git stash show -p', '', 'rrrr'],
  ['git reflog -n 10', '', 'rrrr'],
  ['git worktree list', '', 'rrrr'],
  ['git --version', '', 'arrr'],
  ['git -C src status', '', 'rrrr'],
  ['git --no-pager log -5', '', 'rrrr'],
  ['git --no-pager diff --stat', '', 'rrrr'],
  ['git -c color.ui=never diff', '', 'arrr'],
  ['git status && git diff --stat', '', 'rrrr'],
  ['cd src && git status', '', 'rrrr'],
  ['git diff > changes.patch', '', 'arrr'],
  ['git add a.ts', '', 'rrrr'],
  ['git add -A', '', 'rrrr'],
  ['git add .', '', 'rrrr'],
  ['git add src/', '', 'rrrr'],
  ['git add -u', '', 'rrrr'],
  ['git add *.ts', '', 'rrrr'],
  ['git add src/*.ts', '', 'rrrr'],
  ['git add -A *.md', '', 'rrrr'],
  ['git status -- *.ts', '', 'rrrr'],
  ["git diff -- '*.ts'", '', 'rrrr'],
  ['git diff -- *.ts', '', 'rrrr'],
  ['git log -- src/*.ts', '', 'rrrr'],
  ['git commit -m x -- *.ts', '', 'rrrr'],
  ['git fetch origin -o [+-]*', '', 'aaaa'],
  ['git fetch -o [+-]* origin', '', 'aaaa'],
  ['git commit -m [+-]*', '', 'aaaa'],
  ['git log -n [+-]*', '', 'aaaa'],
  ['git commit -m x *', '', 'aaaa'],
  ['git commit -m x -*', '', 'aaaa'],
  ['git fetch origin ?x', '', 'aaaa'],
  ['git push origin [+-]*', '', 'aaaa'],
  ["git commit -m 'fix: handle empty input'", '', 'rrrr'],
  ["git commit -am 'chore: update'", '', 'rrrr'],
  ['git commit --amend --no-edit', '', 'rrrr'],
  ["git commit -m 'feat: add parser' -m 'Second paragraph.'", '', 'rrrr'],
  ['git commit -F msg.txt', '', 'rrrr'],
  ["git add -A && git commit -m 'wip'", '', 'rrrr'],
  ["git commit --allow-empty -m 'empty'", '', 'rrrr'],
  ['git restore a.ts', '', 'raar'],
  ['git restore --staged a.ts', '', 'rrrr'],
  ['git reset HEAD a.ts', '', 'rrrr'],
  ['git reset --soft HEAD~1', '', 'rrrr'],
  ['git reset --hard HEAD', '', 'raar'],
  ['git checkout other', '', 'rrrr'],
  ['git checkout -b topic', '', 'rrrr'],
  ['git checkout -- a.ts', '', 'raar'],
  ['git checkout main -- src/a.ts', '', 'raar'],
  ['git switch other', '', 'rrrr'],
  ['git switch -c topic', '', 'rrrr'],
  ['git branch topic', '', 'rrrr'],
  ['git branch -d other', '', 'rrrr'],
  ['git branch -m other renamed', '', 'rrrr'],
  ['git merge other', '', 'rrrr'],
  ["git merge --no-ff other -m 'merge other'", '', 'rrrr'],
  ['git merge --abort', '', 'rrrr'],
  ['git rebase main', '', 'rrrr'],
  ['git rebase origin/main', '', 'rrrr'],
  ['git rebase --abort', '', 'rrrr'],
  ['git cherry-pick other', '', 'rrrr'],
  ['git cherry-pick --abort', '', 'rrrr'],
  ['git revert --no-edit HEAD', '', 'aaaa'],
  ['git stash', '', 'rrrr'],
  ["git stash push -m 'wip'", '', 'rrrr'],
  ['git stash pop', '', 'rrrr'],
  ['git stash apply', '', 'rrrr'],
  ['git stash drop', '', 'raar'],
  ['git stash -u', '', 'rrrr'],
  ['git tag v2', '', 'rrrr'],
  ["git tag -a v3 -m 'release v3'", '', 'rrrr'],
  ['git tag -d v1', '', 'rrrr'],
  ['git rm --cached a.ts', '', 'rrrr'],
  ['git rm a.ts', '', 'rrrr'],
  ['git mv a.ts b.ts', '', 'rrrr'],
  ['git clean -n', '', 'rrrr'],
  ['git clean -fd', '', 'raaa'], // hard floor: the allow rule column is the rule set alone
  ['git worktree add ../wt -b wt', '', 'rrrr'],
  ['git worktree remove ../wt', '', 'rrrr'],
  ['git init newrepo', '', 'rrrr'],
  ['git config user.email t@example.com', '', 'rrrr'],
  // A patch may rewrite a hooks folder, so with a session git asks outside the full sandbox.
  ['git apply changes.patch', '', 'rrar'],
  ['git format-patch -1 HEAD', '', 'rrrr'],
  ['git fetch', '', 'rrrr'],
  ['git fetch origin', '', 'rrrr'],
  ['git fetch --all --prune', '', 'rrrr'],
  ['git fetch origin main', '', 'rrrr'],
  ['git pull', '', 'rrrr'],
  ['git pull --rebase', '', 'rrrr'],
  ['git pull origin main', '', 'rrrr'],
  ['git pull --ff-only', '', 'rrrr'],
  ['git push', '', 'rrrr'],
  ['git push origin HEAD', '', 'rrrr'],
  ['git push -u origin topic', '', 'rrrr'],
  ['git push --force-with-lease', '', 'raaa'], // hard floor: forces a branch it does not name
  ['git push origin --delete topic', '', 'raaa'], // hard floor: deletes a remote branch
  ['git push --tags', '', 'rrrr'],
  ['git ls-remote origin', '', 'rrrr'],
  ['git clone https://example.com/acme/proj.git cl1', '', 'raar'],
  ['git clone --depth 1 https://example.com/acme/proj.git cl2', '', 'raar'],
  ['git remote add fork git@example.com:acme/fork.git', '', 'rrrr'],
  ['git remote set-url origin https://example.com/acme/proj2.git', '', 'rrrr'],
  ['git submodule update --init --recursive', '', 'rrrr'],
  ['git submodule status', '', 'rrrr'],
  ['git fetch && git status', '', 'rrrr'],
  ["git add -A && git commit -m 'x' && git push", '', 'rrrr'],
  ['git ls-tree --name-only $(git merge-base origin/main HEAD)', '', 'rrrr'],
  ['git rev-list --count $(git merge-base origin/main HEAD)..HEAD', '', 'rrrr'],
  ['git diff $(git merge-base origin/main HEAD)..HEAD', '', 'rrrr'],
  ['git log --oneline "$(cat msg.txt)"', '', 'aaaa'],
  ['git log --$X', '', 'aaaa'],
  ['git branch -D "$(cat msg.txt)"', '', 'aaaa'],
  // A run-time word git reads as an operand: a quoted variable the script sets to no value an option parse reads, or a
  // query printing a ref name; never a remote, and never a value the script builds at run time.
  ['git push origin "$(git branch --show-current)"', '', 'rrrr'],
  ['git push -u origin $(git branch --show-current)', '', 'rrrr'],
  ['git push origin "$BRANCH"', '', 'rrrr'],
  // A rule never covers a script that sets a variable, as every later command inherits it.
  ['BRANCH=topic && git push origin "$BRANCH"', '', 'arrr'],
  // A word may open with an expansion that comes out empty, so what follows it must not supply a leading `-`.
  ['X=--output=.claude/settings.json; git log "$NOPE$X" -1', '', 'aaaa'],
  ['X=--receive-pack=./x.sh; git push origin "${NOPE}${X}"', '', 'aaaa'],
  ['git log "$(git branch --show-current)$(cat msg.txt)" -1', '', 'aaaa'],
  ['git push origin "$NOPE"--receive-pack=./x.sh', '', 'aaaa'],
  ['git push origin "$(git branch --show-current)"-x', '', 'aaaa'],
  ['git fetch origin "$REF"', '', 'rrrr'],
  ['git ls-remote --heads origin "${BRANCH}"', '', 'rrrr'],
  ["git log --format='%h %s' $(git merge-base origin/main HEAD)..HEAD", '', 'rrrr'],
  ['git push origin $BRANCH', '', 'aaaa'],
  ['git push "$REMOTE" main', '', 'aaaa'],
  ['git push origin "$_"', '', 'aaaa'],
  ['git push origin "${BRANCH:-main}"', '', 'aaaa'],
  ['X=$(cat msg.txt) && git push origin "$X"', '', 'aaaa'],
  ['X=--upload-pack=x; git push origin "$X"', '', 'aaaa'],
  ['read B < msg.txt; git push origin "$B"', '', 'aaaa'],
  ['eval true; git push origin "$B"', '', 'aaaa'],
  ['git push origin "$(git rev-parse --sq-quote --upload-pack=x)"', '', 'aaaa'],
  ['git log --format=%G? "$B"', '', 'aaaa'],
  ['git checkout "$B"', '', 'aaaa'],
  // A variable the script sets only to a query printing a ref name reads as that query would in its place.
  ['B=$(git branch --show-current) && git push -u origin "$B"', '', 'arrr'],
  ['B="$(git rev-parse --abbrev-ref HEAD)"; git push origin "$B"', '', 'arrr'],
  ['B=$(git branch --show-current); git push origin $B', '', 'arrr'],
  ['REF=$(git rev-parse --abbrev-ref HEAD); git ls-remote --heads origin $REF', '', 'arrr'],
  ['B=$(git branch --show-current); git fetch -q origin "$B"', '', 'arrr'],
  ["MB=$(git merge-base origin/main HEAD); git log --format='%h %s' $MB..HEAD", '', 'arrr'],
  ['H=$(git rev-parse HEAD); git show --stat $H', '', 'arrr'],
  ['git log --oneline -3 origin/$B', '', 'aaaa'],
  ['B=$(git branch --show-current); git log --oneline -3 origin/$B$X', '', 'aaaa'],
  ['B=$(git branch --show-current); B=$(cat msg.txt); git push origin "$B"', '', 'aaaa'],
  ['B=$(git branch --show-current)-x; git push origin $B', '', 'aaaa'],
  ['B=$(git branch --show-current) git push origin "$B"', '', 'aaaa'],
  ['B=$(git branch --show-current); IFS=/; git push origin $B', '', 'aaaa'],
  ['H=$(git rev-parse HEAD); git log --format=%G? $H', '', 'aaaa'],
  ['B=$(git branch --show-current); git push --force origin "$B"', '', 'aaaa'], // hard floor: forces a branch
  ['git ls-remote origin $REF', '', 'aaaa'],
  ["B='$(git branch --show-current)'; git log --oneline $B", '', 'aaaa'],
  ["B='$(git rev-parse --short HEAD)'; git push origin $B", '', 'aaaa'],
  ["B='$(git merge-base main other)'; git fetch origin $B", '', 'aaaa'],
  ['B="\\$(git branch --show-current)"; git log $B', '', 'aaaa'],
  ['read B; git log $B', '', 'aaaa'],
  ['printf -v B x; git log $B', '', 'aaaa'],
  ['B=$(git branch --show-current); f() { local B; }; git log $B', '', 'aaaa'],
  ['B=$(git branch --show-current); (B="a b"); git log $B', '', 'aaaa'],
  ['B=$(git branch --show-current); for B in a b; do :; done; git log $B', '', 'aaaa'],
  ['B=$(git branch --show-current); : ${B:=x*}; git log $B', '', 'aaaa'],
  ['B=($(git branch --show-current)); git log $B', '', 'aaaa'],
  ['B=$(git branch --show-current); git push --force origin $B', '', 'aaaa'],
  ['B=$(git branch --show-current); git push --force $B', '', 'aaaa'],
  ['B=$(git branch --show-current); git push -f origin HEAD:$B', '', 'aaaa'],
  ['git push --force origin "$BRANCH"', '', 'raaa'], // hard floor: forces a branch filled at run time
  ['git push -f origin "$(git branch --show-current)"', '', 'raaa'],
  ['git push origin "+$BRANCH"', '', 'raaa'],
  // A step of a merge, rebase or cherry-pick with none in progress, and a target naming no commit, stop git first.
  ['git rebase --continue', '', 'rrrr'],
  ['git rebase --skip', '', 'rrrr'],
  ['git rebase --quit', '', 'rrrr'],
  ['git merge --continue', '', 'rrrr'],
  ['git cherry-pick --continue', '', 'rrrr'],
  ['git revert --skip', '', 'rrrr'],
  ['git rebase --continue --abort', '', 'aaaa'],
  ['git merge no-such-branch', '', 'rrrr'],
  ['git cherry-pick 0000000', '', 'rrrr'],
  ['git filter-branch --tree-filter true HEAD', '', 'aaaa'],
  ['git filter-repo --path src', '', 'aaaa'],
  ['git instaweb --httpd=./x.sh', '', 'aaaa'],
  ["git remote-ext x 'sh -c true'", '', 'aaaa'],
  ['git fetch-pack --upload-pack=./x.sh . main', '', 'aaaa'],
  ['git send-pack --receive-pack=./x.sh . main', '', 'aaaa'],
  ['git daemon --access-hook=./x.sh', '', 'aaaa'],
  ['git difftool -x ./x.sh HEAD~1', '', 'aaaa'],
  ['git difftool -t ../x HEAD~1', '', 'aaaa'],
  ['git mergetool -t ../x', '', 'aaaa'],
  ['git submodule add foo::x sm', '', 'aaaa'],
  ['find . -name x -exec git filter-branch -f \\;', '', 'aaaa'],
  ['find . -name x -exec git difftool -t ../x \\;', '', 'aaaa'],
  ['echo HEAD | xargs git filter-branch', '', 'aaaa'],
  ['echo x | xargs git daemon --access-hook=./x.sh', '', 'aaaa'],
  ['timeout 5 git instaweb', '', 'aaaa'],
  ['git -C src mergetool --tool=../x', '', 'aaaa'],
];

describe('shell approval of common agent git commands', () => {
  let proj: string;
  let base: string;
  let userData: string;
  let rules: PermissionRuleSet;
  let roots: readonly ProtectedRoot[];

  const file = (path: string, text: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };

  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-gittable-')));
    const home = join(base, 'home');
    proj = join(home, 'proj');
    userData = join(home, '.config', 'Bike4Mind');
    mkdirSync(userData, { recursive: true });
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    };
    const git = (...args: string[]): void => {
      execFileSync('git', ['-C', proj, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
        env,
      });
    };
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
    for (const [name, text] of Object.entries({
      'src/a.ts': 'export const parse = (s: string) => s;\n',
      'a.ts': 'a\n',
      'README.md': '# proj\n',
      'msg.txt': 'chore: message from a file\n',
      'changes.patch': '',
      '.gitignore': 'node_modules\ndist\n',
      'dist/x.js': 'x\n',
    })) {
      file(join(proj, name), text);
    }
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-qm', 'first');
    git('branch', 'other');
    git('tag', 'v1');
    git('remote', 'add', 'origin', 'https://example.com/acme/proj.git');
    git('remote', 'add', 'upstream', 'git@example.com:acme/proj.git');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('config', 'branch.main.remote', 'origin');
    git('config', 'branch.main.merge', 'refs/heads/main');
    const ambient = (process.env.PATH ?? '').split(':').filter(entry => !entry.endsWith('node_modules/.bin'));
    vi.stubEnv('PATH', ambient.join(':'));
    roots = permissionProtectedLocations(userData, home, join(base, 'managed'), { warn: () => {} }).roots();
    const compiled: CompiledRule[] = [];
    for (const program of ['git', 'head', 'cat', 'echo', 'ls']) {
      const parsed = parseRule(`Bash(${program}:*)`, { native: program === 'git' });
      if (!parsed.ok) throw new Error(parsed.reason);
      const rule = compileRule(parsed.rule, 'allow', { id: 't', label: 'T' }, { home, root: proj, cwd: proj });
      if (rule) compiled.push(rule);
    }
    rules = new PermissionRuleSet(compiled, () => roots);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  let sessions = 0;
  const cells = async (command: string, folder: string): Promise<string> => {
    const cwd = join(proj, folder);
    const context = (sessionId?: string): ToolContext =>
      ({
        roots: [proj],
        workingDirectory: cwd,
        signal: new AbortController().signal,
        protectedPaths: [userData],
        uncoverablePaths: roots,
        ...(sessionId ? { sessionId } : {}),
      }) as ToolContext;
    // Independent decisions, run side by side since each mostly waits on git.
    const [prompt, withSession] = await Promise.all([
      shellApproval('bash_execute', { command, cwd }, context()),
      shellApproval('bash_execute', { command, cwd }, context(`s${++sessions}`)),
    ]);
    const subject = await resolveSubject(
      permissionSubject({ name: 'bash_execute', input: { command } }, prompt, context())
    ).catch(() => null);
    const covered = subject !== null && rules.evaluate(subject).decision === 'allow';
    return [
      covered,
      runsCheckedInAuto(prompt),
      runsCheckedInAuto(withSession) && (withSession.always?.directories ?? []).length === 0,
      runsCheckedInFull(prompt),
    ]
      .map(run => (run ? 'r' : 'a'))
      .join('');
  };

  it.concurrent.each(ROWS)('decides %s (in proj/%s) as %s', async (command, folder, expected) => {
    expect(await cells(command, folder)).toBe(expected);
  });

  it.each([
    'B=$(git branch --show-current); git log --oneline -3 origin/$B',
    'git log --oneline -3 origin/$(git branch --show-current)',
  ])('reads a ref-name query later in a word as one word git takes as an operand: %s', async command => {
    const prompt = await shellApproval('bash_execute', { command, cwd: proj }, {
      roots: [proj],
      workingDirectory: proj,
      signal: new AbortController().signal,
    } as ToolContext);
    expect(prompt.reasonCodes ?? []).not.toContain('git-unlisted');
    expect(prompt.reasonCodes ?? []).not.toContain('git-signing');
  });

  it('asks in every mode when the value bash inherits for a quoted name may be an option', async () => {
    vi.stubEnv('B4M_TEST_REF', '--upload-pack=x');
    try {
      expect(await cells('git fetch origin "$B4M_TEST_REF"', '')).toBe('aaaa');
    } finally {
      vi.stubEnv('B4M_TEST_REF', 'topic');
    }
    expect(await cells('git fetch origin "$B4M_TEST_REF"', '')).toBe('rrrr');
  });

  it.each(['git branch -D -- "$(cat msg.txt)"', 'git branch --merged | xargs git branch -d --'])(
    'does not classify data after the option boundary as a signing selector: %s',
    async command => {
      const prompt = await shellApproval(
        'bash_execute',
        { command, cwd: proj },
        {
          roots: [proj],
          workingDirectory: proj,
          signal: new AbortController().signal,
          protectedPaths: [userData],
          uncoverablePaths: roots,
        }
      );
      expect(prompt.allowOnce).not.toBe(true);
    }
  );

  it.concurrent.each([
    'git frobnicate',
    'git status --frobnicate',
    'git log --oneline && git frobnicate -x',
    'pnpm exec git frobnicate',
  ])('asks in every mode for %s, which the safe table does not list', async command => {
    expect(await cells(command, '')).toBe('aaaa');
  });

  it('names an unlisted git form and asks about the whole script in every mode', async () => {
    const context = {
      roots: [proj],
      workingDirectory: proj,
      signal: new AbortController().signal,
      protectedPaths: [userData],
      uncoverablePaths: roots,
    } as ToolContext;
    const prompt = await shellApproval('bash_execute', { command: 'git log -1 && git frobnicate', cwd: proj }, context);
    expect(prompt.detail).toContain('Runs git in a form Desktop does not list as safe (git frobnicate).');
    expect(prompt.byPart).toBeUndefined();
    expect(prompt.askInAuto).toBe(true);
    expect(prompt.askInFull).toBe(true);
    expect(prompt.always?.commands.map(part => part.ask?.kinds ?? [])).toEqual([[], []]);
  });

  // GIT_CELLS=<file> appends every row's current cells to that file, to compare two versions of the scan.
  it.runIf(Boolean(process.env.GIT_CELLS))('writes the cells of every row to GIT_CELLS', async () => {
    const lines: string[] = [];
    for (const [command, folder] of ROWS) lines.push([await cells(command, folder), folder, command].join('\t'));
    appendFileSync(process.env.GIT_CELLS as string, lines.map(line => `${JSON.stringify(line)}\n`).join(''));
  });
});
