import { describe, expect, it } from 'vitest';
import { ghNamedRepositories, githubReadGrant } from './sandboxRouting';
import { scanShell } from './shellScan';

const SCOPE = new Set(['bike4mind/bike4mind']);

async function grant(command: string, scope: ReadonlySet<string> = SCOPE, platform: NodeJS.Platform = 'darwin') {
  const scan = await scanShell(command, process.cwd(), [process.cwd()]);
  if (!scan) throw new Error(`no scan for ${command}`);
  return githubReadGrant(scan, command, scope, platform);
}

describe('githubReadGrant', () => {
  it.each([
    'gh pr view 12',
    'for n in 1 2 3; do gh pr view $n --json state; done',
    'gh pr view 12 --json title,body --jq .title',
    "gh pr view 12 --json title,body | jq -r '.title'",
    "gh pr view 12 --json title | jq -rc --arg a b --argjson n 1 --indent 2 '.title | ascii_downcase'",
    'for n in 1 2; do gh pr view $n --json state | jq -S .; done',
    'gh pr diff 12',
    'gh pr view 12 -R Bike4Mind/bike4mind',
    'gh pr view 12 --repo=bike4mind/BIKE4MIND',
    'gh pr view https://github.com/Bike4Mind/bike4mind/pull/12',
    'gh run list --limit 5',
    'gh api repos/Bike4Mind/bike4mind/pulls/12',
    'gh api repos/{owner}/{repo}/pulls --jq ".[].number"',
    'cd sub && gh issue view 3',
    'gh pr list --limit 5 -R Bike4Mind/bike4mind',
    'gh issue list --state open',
    'gh run view 123 --json jobs',
    'gh repo view --json name',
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
    ['another program beside gh', 'gh pr view 12 --json title | head -1'],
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
    ['a for loop over computed words', 'for n in $(cat x); do gh pr view $n; done'],
    ['gh api graphql', 'gh api graphql -f query=x'],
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

describe('ghNamedRepositories', () => {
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
  ])('reads %j as %j', (args, expected) => {
    expect(ghNamedRepositories(args)).toEqual(expected);
  });
});
