import { describe, expect, it } from 'vitest';
import { ghReadRepositories, githubReadGrant, gitGrantFetches, programOf, readGrantScript } from './sandboxRouting';
import { scanShell, type ShellScan } from './shellScan';

const SCOPE = new Set(['bike4mind/bike4mind']);

async function grant(command: string, scope: ReadonlySet<string> = SCOPE, platform: NodeJS.Platform = 'darwin') {
  const scan = await scanShell(command, process.cwd(), [process.cwd()]);
  // A script the scan cannot read gets no grant.
  if (!scan) return false;
  return githubReadGrant(scan, command, scope, platform);
}

describe('githubReadGrant', () => {
  it.each([
    'gh pr view 12',
    'gh pr view 12 --json title,body --jq .title',
    "gh pr view 12 --json title,body | jq -r '.title'",
    "gh pr view 12 --json title | jq -rc --arg a b --argjson n 1 --indent 2 '.title | ascii_downcase'",
    'gh pr diff 12',
    'gh pr view 12 -R Bike4Mind/bike4mind',
    'gh pr view 12 --repo=bike4mind/BIKE4MIND',
    'gh pr view https://github.com/Bike4Mind/bike4mind/pull/12',
    'gh run list --limit 5',
    'gh api repos/Bike4Mind/bike4mind/pulls/12',
    "gh api 'repos/{owner}/{repo}/pulls' --jq '.[].number'",
    'gh pr view 12 --comments -R Bike4Mind/bike4mind',
    'gh pr view 12 --json=title --jq=.title',
    'gh pr list -s open -L 5',
    'gh pr view 12 2>&1 && gh pr view 13',
    'gh pr view 12 >/dev/null 2>/dev/null; gh pr view 13',
    'gh pr view 12 || gh pr view 13',
    'gh pr view 12\ngh pr view 13',
    "gh pr view 12 --json title | jq -r --arg x 'a b' '.title'",
    'cd sub && gh issue view 3',
    'gh pr list --limit 5 -R Bike4Mind/bike4mind',
    'gh issue list --state open',
    'gh run view 123 --json jobs',
    'gh repo view --json name',
    'gh repo view Bike4Mind/bike4mind --json name',
    'gh release list',
    'gh workflow list',
  ])('gives the read grant to %s', async command => {
    expect(await grant(command)).toBe(true);
  });

  it.each([
    ['a write', 'gh pr comment 12 --body hi'],
    ['a write beside a read', 'gh pr view 12 && gh pr merge 12'],
    ['an API write', 'gh api -X POST repos/Bike4Mind/bike4mind/issues -f title=x'],
    ['a repository outside the scope', 'gh pr view 12 -R other/repo'],
    ['a URL outside the scope', 'gh pr view https://github.com/other/repo/pull/1'],
    ['an API path outside the scope', 'gh api repos/other/repo/pulls'],
    ['an API path outside /repos', 'gh api user'],
    ['GH_REPO', 'GH_REPO=other/repo gh pr view 12'],
    ['GH_HOST', 'GH_HOST=example.com gh pr view 12'],
    ['gh auth', 'gh auth token'],
    ['gh auth beside a read', 'gh pr view 1; gh auth status'],
    ['pr checks, which reads by node id', 'gh pr checks 12'],
    ['search', 'gh search prs is:open'],
    ['pr status', 'gh pr status'],
    ['a git network part', 'git fetch && gh pr view 12'],
    ['no gh part', 'ls'],
    ['code the scan cannot read', 'gh pr view 12; bash -c "$(cat x)"'],
    ['a read not recorded and fitted', 'gh release view v1'],
    ['another unrecorded read', 'gh label list'],
    ['issue status', 'gh issue status'],
    ['a fitted read beside an unrecorded one', 'gh pr view 12 && gh gist list'],
    // Text filters (head, grep, ...) now take the grant beside gh; sandboxRouting.githubLogin.test.ts has their table.
    ['another program beside gh', "gh pr view 12 --json title | sed 's/a/b/'"],
    ['jq reading a filter file', 'gh pr view 12 --json title | jq -f filter.jq'],
    ['jq reading a file operand', 'gh pr view 12 --json title | jq . other.json'],
    ['jq with an unknown option', 'gh pr view 12 --json title | jq --seq .'],
    ['jq loading modules', 'gh pr view 12 --json title | jq -L /tmp .'],
    ['jq with a raw file', 'gh pr view 12 --json title | jq --rawfile x f .'],
    ['jq by path', 'gh pr view 12 --json title | ./jq .'],
    ['jq with an expansion', 'gh pr view 12 --json title | jq "$FILTER"'],
    ['jq alone', "jq -n '1'"],
    ['gh by relative path', './gh pr view 1'],
    ['gh by absolute path', '/tmp/gh pr view 1'],
    ['gh through command', 'command gh pr view 1'],
    ['gh through env', 'env gh pr view 1'],
    ['a PATH change', 'PATH=/tmp:$PATH gh pr view 1'],
    ['a function named gh', 'gh() { :; }; gh pr view 1'],
    ['an alias', 'alias gh=./x; gh pr view 1'],
    ['a for loop', 'for n in 1 2; do gh pr view $n; done'],
    ['a for loop setting PATH', 'for PATH in .:/usr/bin:/bin; do gh pr view 1; done'],
    ['a C-style for loop', 'for ((i = 0; i < 2; i++)); do gh pr view 1; done'],
    ['a while loop', 'while gh pr view 1; do gh pr view 2; done'],
    ['an until loop', 'until gh pr view 1; do gh pr view 2; done'],
    ['a select loop', 'select n in 1 2; do gh pr view $n; done'],
    ['an unquoted brace', 'gh api repos/{owner}/{repo}/pulls'],
    ['an expansion in a gh word', 'gh pr view $N'],
    ['a glob in a gh word', 'gh pr view 1*'],
    ['a home path', 'gh pr view ~1'],
    ['--web', 'gh pr view 1 --web'],
    ['--web single-quoted', "gh pr view 1 '--web'"],
    ['--web double-quoted', 'gh pr view 1 "--web"'],
    ['--web escaped', 'gh pr view 1 \\--web'],
    ['--web with a value', 'gh pr view 1 --web=true'],
    ['-w in a short cluster', 'gh pr view 1 -cw'],
    ['an unlisted option', 'gh pr list --json number --no-such-flag'],
    ['an option value missing', 'gh pr view 1 --json'],
    ['--', 'gh pr view -- 1'],
    ['an output redirect', 'gh pr view 1 > pr.txt'],
    ['an input redirect', 'gh pr view 12 --json title < /dev/null'],
    ['a here-document with a substitution', 'gh pr view 1 <<-EOF\n\t$(touch x)\n\tEOF'],
    ['a here-document', 'gh pr view 1 <<EOF\nx\nEOF'],
    ['a here-string', 'gh pr view 1 <<< x'],
    ['unset PATH', 'unset PATH; gh pr view 1'],
    ['unset GH_CONFIG_DIR', 'unset GH_CONFIG_DIR; gh pr view 1'],
    ['an arithmetic assignment in a test', '[[ 1 -eq "PATH=0" ]]; gh pr view 1'],
    ['an arithmetic command', '((1,GH_CONFIG_DIR=0)); gh pr view 1'],
    ['a subshell', '(gh pr view 1)'],
    ['a brace group', '{ gh pr view 1; }'],
    ['if', 'if gh pr view 1; then gh pr view 2; fi'],
    ['case', 'case x in x) gh pr view 1;; esac'],
    ['a test before gh', '[ -f x ] && gh pr view 1'],
    ['time', 'time gh pr view 1'],
    ['a negation', '! gh pr view 1'],
    ['a comment', 'gh pr view 1 # note'],
    ['a backslash-newline', 'gh pr view \\\n1'],
    ['a repository in a short cluster', 'gh pr view 1 -cR other/repo'],
    ['an API repository past a short cluster', 'gh api -iq x repos/other/repo/pulls'],
    ['a repeated option', 'gh pr view 1 -R Bike4Mind/bike4mind -R other/repo'],
    ['a repeated method', 'gh api -X GET -X POST repos/Bike4Mind/bike4mind'],
    ['two API endpoints', 'gh api repos/Bike4Mind/bike4mind repos/other/repo'],
    ['run view --log', 'gh run view 1 --log'],
    ['a trailing pipe', 'gh pr view 1 |'],
    ['an empty command', 'gh pr view 1 ;; gh pr view 2'],
    ['gh quoted as a word', '"gh" pr view 1'],
    ['a run in the background', 'gh pr view 1 &'],
    ['jq with a glob filter', 'gh pr view 1 --json n | jq *'],
    ['jq with a home filter', 'gh pr view 1 --json n | jq ~'],
    ['jq importing a module', 'gh pr view 1 --json n | jq \'import "x" as x; .\''],
    ['jq including a module', 'gh pr view 1 --json n | jq \'include "x"; .\''],
    ['gh api graphql', 'gh api graphql -f query=x'],
    ['repo view of another repository', 'gh repo view other/secret'],
    ['repo view of another repository by host', 'gh repo view github.com/other/x'],
    ['repo view of an ssh address', 'gh repo view git@github.com:Bike4Mind/bike4mind.git'],
    ['repo view with two positionals', 'gh repo view Bike4Mind/bike4mind other/x'],
    ['a repository with a trailing slash', 'gh pr view 1 -R Bike4Mind/bike4mind/'],
    ['a tilde after =', 'gh pr view a=~'],
    ['a tilde after :', 'gh pr view a=b:~'],
    ['a tilde-plus assignment', 'X=~+ gh pr view 1'],
    ['a tilde in double quotes', 'gh pr view "~"'],
    ['jq reading module metadata', 'gh pr view 1 --json n | jq \'"a" | modulemeta\''],
    ['jq reading the search list', 'gh pr view 1 --json n | jq get_search_list'],
  ])('withholds the read grant from %s', async (_name, command) => {
    expect(await grant(command)).toBe(false);
  });

  it('is macOS only', async () => {
    expect(await grant('gh pr view 12', SCOPE, 'linux')).toBe(false);
  });

  it('needs a project repository in scope', async () => {
    expect(await grant('gh pr view 12', new Set())).toBe(false);
  });
});

describe('ghReadRepositories', () => {
  it.each<[string[], string[] | null]>([
    [['pr', 'view', '1'], []],
    [['pr', 'view', '1', '-R', 'O/R'], ['o/r']],
    [['pr', 'view', '1', '-RO/R'], ['o/r']],
    [['pr', 'view', '1', '--repo', 'github.com/o/r'], ['o/r']],
    [['pr', 'view', '1', '--repo=https://github.com/o/r.git'], ['o/r']],
    [['pr', 'view', 'https://github.com/o/r/pull/1'], ['o/r']],
    [['pr', 'view', '1', '-R', 'example.com/o/r'], null],
    [['pr', 'view', 'https://example.com/o/r/pull/1'], null],
    [['api', 'repos/o/r/pulls'], ['o/r']],
    [['api', '/repos/o/r'], ['o/r']],
    [['api', 'https://api.github.com/repos/o/r/pulls'], ['o/r']],
    [['api', '-H', 'Accept: x', 'repos/o/r'], ['o/r']],
    [['api', 'repos/{owner}/{repo}/pulls'], []],
    [['api', 'graphql', '-f', 'query=x'], null],
    [['api', 'user'], null],
    [['api', 'repos/o'], null],
    [['api'], null],
    [['pr', 'view', '1', '-cR', 'Other/Repo'], ['other/repo']],
    [['pr', 'view', '1', '-cROther/Repo'], ['other/repo']],
    [['api', '-iq', 'x', 'repos/other/repo/pulls'], ['other/repo']],
    [['api', '-iq', 'repos/o/r', 'repos/other/repo'], ['other/repo']],
    [['api', 'repos/o/r', 'repos/other/repo'], null],
    [['api', '-X', 'GET', 'repos/o/r'], null],
    [['pr', 'view', '1', '-R', 'o/r', '-R', 'x/y'], null],
    [['pr', 'view', '1', '--json', 'a', '--json=b'], null],
    [['pr', 'view', '1', '-c', '--comments'], null],
    [['run', 'view', '1', '--log'], null],
    [['run', 'view', '1', '--log-failed'], null],
    [['repo', 'view'], []],
    [['repo', 'view', 'O/R'], ['o/r']],
    [['repo', 'view', 'github.com/o/r'], ['o/r']],
    [['repo', 'view', 'https://github.com/o/r.git'], ['o/r']],
    [['repo', 'view', 'other/secret'], ['other/secret']],
    [['repo', 'view', 'git@github.com:o/r.git'], null],
    [['repo', 'view', 'example.com/o/r'], null],
    [['repo', 'view', 'o/r', 'x/y'], null],
    [['repo', 'view', 'r'], null],
    [['pr', 'view', '1', '-R', 'o/r/'], null],
  ])('reads %j as %j', (args, expected) => {
    expect(ghReadRepositories(args)).toEqual(expected);
  });
});

describe('readGrantScript', () => {
  it.each<[string, string[][] | null]>([
    ['gh pr view 1', [['gh', 'pr', 'view', '1']]],
    ['gh pr view a=~', null],
    ['gh pr view a=b:~', null],
    ['X=~+ gh pr view 1', null],
    ['gh pr view \\~', [['gh', 'pr', 'view', '~']]],
    ["gh pr view '~'", [['gh', 'pr', 'view', '~']]],
    [
      "gh pr view 1 --jq '.a | .b' | jq -r .",
      [
        ['gh', 'pr', 'view', '1', '--jq', '.a | .b'],
        ['jq', '-r', '.'],
      ],
    ],
    [
      'cd sub && gh pr view "1" 2>&1',
      [
        ['cd', 'sub'],
        ['gh', 'pr', 'view', '1'],
      ],
    ],
    ['gh pr view \\--web', [['gh', 'pr', 'view', '--web']]],
    ['gh pr view 1;', [['gh', 'pr', 'view', '1']]],
    ['gh pr view 1 &', null],
    ['gh pr view 1 |& jq .', null],
    ['gh pr view "$X"', null],
    ['gh pr view 1 2>err.txt', null],
    ["gh pr view 'unterminated", null],
    ['ls', null],
  ])('reads %j', (script, expected) => {
    expect(readGrantScript(script)).toEqual(expected);
  });
});

describe('githubReadGrant: git', () => {
  const ORIGIN = ['https://github.com/Bike4Mind/bike4mind.git'];

  /** The grant with every git part's remote resolved to `urls`, as `gitRemoteUrlsFor` would. */
  async function gitGrant(command: string, urls: readonly string[] = ORIGIN) {
    const scan = await scanShell(command, process.cwd(), [process.cwd()]);
    if (!scan) return false;
    const remotes = new Map(
      scan.commands.filter(entry => programOf(entry.text)?.program === 'git').map(e => [e, urls])
    );
    return githubReadGrant(scan, command, SCOPE, 'darwin', remotes);
  }

  it.each([
    'git fetch origin && git log --oneline -5',
    'git fetch',
    'git fetch --prune origin',
    'git ls-remote origin',
    'cd src && git fetch origin main',
    'git fetch origin && gh pr view 12',
  ])('gives the read grant to %s', async command => {
    expect(await gitGrant(command)).toBe(true);
  });

  it('takes an ssh remote and any case of the repository name', async () => {
    expect(await gitGrant('git fetch origin', ['git@github.com:BIKE4MIND/Bike4Mind.git'])).toBe(true);
  });

  it.each([
    ['a push', 'git push origin main'],
    ['a pull', 'git pull origin main'],
    ['a clone', 'git clone https://github.com/Bike4Mind/bike4mind'],
    ['a submodule update', 'git submodule update --init'],
    ['a fetch with -c', 'git -c x.y=z fetch origin'],
    ['a fetch with --upload-pack', 'git fetch --upload-pack=x origin'],
    ['a fetch of every remote', 'git fetch --all'],
    ['a fetch with a refspec that moves a branch', 'git fetch origin +main:main'],
    ['a fetch by URL', 'git fetch https://github.com/Bike4Mind/bike4mind'],
    ['an ls-remote by URL', 'git ls-remote https://example.com/x'],
    ['a git environment variable', 'GIT_DIR=x git fetch origin'],
    ['git reports alone', 'git log --oneline -5'],
    ['a git write beside a fetch', 'git fetch origin && git checkout main'],
    ['a fetch beside a gh write', 'git fetch origin && gh pr comment 1 --body x'],
  ])('refuses %s', async (_label, command) => {
    expect(await gitGrant(command)).toBe(false);
  });

  it('refuses a remote outside the scope or off GitHub', async () => {
    expect(await gitGrant('git fetch origin', ['https://github.com/other/repo.git'])).toBe(false);
    expect(await gitGrant('git fetch origin', ['https://gitlab.com/bike4mind/bike4mind.git'])).toBe(false);
    expect(await gitGrant('git fetch origin', [...ORIGIN, 'https://github.com/other/repo.git'])).toBe(false);
  });

  it('refuses a fetch whose remote did not resolve', async () => {
    const command = 'git fetch origin';
    const scan = await scanShell(command, process.cwd(), [process.cwd()]);
    expect(scan && githubReadGrant(scan, command, SCOPE, 'darwin')).toBe(false);
  });

  it('says which calls need the git server', async () => {
    const scanned = async (command: string) => (await scanShell(command, process.cwd(), [process.cwd()])) as ShellScan;
    expect(gitGrantFetches(await scanned('git fetch origin && git log -1'))).toBe(true);
    expect(gitGrantFetches(await scanned('gh pr view 1 && git log -1'))).toBe(false);
  });
});
