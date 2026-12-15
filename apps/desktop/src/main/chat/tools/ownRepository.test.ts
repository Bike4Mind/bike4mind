import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ghFileOperands,
  impliedPushBranch,
  repositoryWrite,
  writesOwnRepository,
  type GitReader,
} from './ownRepository';

const cwd = '/work/proj';
const words = (command: string) => command.split(' ');

describe('repositoryWrite', () => {
  it.each([
    ['git push', { kind: 'push', cwd, destinations: [], force: false }],
    ['git push -u origin feat/x', { kind: 'push', cwd, remote: 'origin', destinations: ['feat/x'], force: false }],
    ['git push origin HEAD', { kind: 'push', cwd, remote: 'origin', destinations: [''], force: false }],
    [
      'git push origin HEAD:heads/main',
      { kind: 'push', cwd, remote: 'origin', destinations: ['heads/main'], force: false },
    ],
    [
      'git push --force-with-lease origin HEAD:refs/heads/feat/x',
      { kind: 'push', cwd, remote: 'origin', destinations: ['feat/x'], force: true },
    ],
    ['git push -fu origin feat/x', { kind: 'push', cwd, remote: 'origin', destinations: ['feat/x'], force: true }],
    ['git push origin +feat/x', { kind: 'push', cwd, remote: 'origin', destinations: ['feat/x'], force: true }],
  ])('reads %s', (command, expected) => {
    expect(repositoryWrite(words(command), cwd)).toEqual(expected);
  });

  it.each([
    'git push https://example.com/evil/repo.git main',
    'git push git@example.com:evil/repo.git',
    'git push ../elsewhere main',
    'git push origin :main',
    'git push --delete origin feat/x',
    'git push --mirror origin',
    'git push --all origin',
    'git push --repo=evil origin',
    'git push --receive-pack=evil origin',
    'git -C /elsewhere push',
    'git -c remote.origin.url=evil push',
    'git fetch origin',
  ])('cannot pin %s to a configured remote', command => {
    expect(repositoryWrite(words(command), cwd)).toBeNull();
  });

  it.each([
    ['gh pr create --title x --body y', { kind: 'github', cwd }],
    ['gh issue comment 12 --body y', { kind: 'github', cwd }],
    ['gh pr create -R acme/app --title x', { kind: 'github', cwd, repository: { owner: 'acme', name: 'app' } }],
    [
      'gh pr comment https://github.com/acme/app/pull/3 --body y',
      { kind: 'github', cwd, repository: { owner: 'acme', name: 'app' } },
    ],
    [
      'gh api -X PATCH repos/acme/app/pulls/3 -f body=x',
      { kind: 'github', cwd, repository: { owner: 'acme', name: 'app' } },
    ],
    ['gh api repos/{owner}/{repo}/issues/3/comments -f body=x', { kind: 'github', cwd }],
    [
      'gh api -iq .x repos/victim/repo/issues -f title=t',
      { kind: 'github', cwd, repository: { owner: 'victim', name: 'repo' } },
    ],
  ])('reads %s', (command, expected) => {
    expect(repositoryWrite(words(command), cwd)).toEqual(expected);
  });

  it.each([
    'gh pr create -R ghe.example.com/acme/app',
    'gh pr create --hostname ghe.example.com',
    'gh pr comment https://github.com/other/app/pull/3 -R acme/app',
    'gh pr comment https://example.com/acme/app/pull/3',
    'gh api -X POST /gists -f description=x',
    'gh api graphql -f query=mutation{}',
    'gh api -X POST repos/{owner}/x/issues',
    'gh gist create notes.md',
    'gh pr create -Rvictim/repo --title t',
    'gh pr create -R=victim/repo --title t',
    'gh pr comment 3 -Fnotes.md',
    'gh api -X DELETE repos/acme/app/git/refs/heads/main',
    'gh api -X PUT repos/acme/app/pulls/7/merge',
    'gh api -X DELETE repos/acme/app',
    'gh api -X DELETE repos/acme/app/branches/main/protection',
    'gh api -X PATCH repos/acme/app -f default_branch=feature',
    'gh api -XDELETE repos/acme/app/issues/3',
    'gh api --method=PUT repos/acme/app/pulls/7/merge',
    'gh api -iFbody=@x repos/acme/app/issues',
    'gh api -Fbody=@/etc/x repos/acme/app/issues',
  ])('cannot pin %s to one repository', command => {
    expect(repositoryWrite(words(command), cwd)).toBeNull();
  });
});

describe('writesOwnRepository', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A git that answers from a table keyed on the joined arguments; anything else fails. */
  const gitWith =
    (answers: Record<string, string>): GitReader =>
    async (_cwd, args) =>
      answers[args.join(' ')] ?? null;
  const origin = { 'config --get remote.origin.url': 'git@github.com:acme/app.git' };
  const pushRemotes = {
    'remote get-url --push origin': 'https://github.com/acme/app',
    'remote get-url --push fork': 'git@github.com:someone/app.git',
    'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/trunk',
  };
  const push = (command: string) => {
    const write = repositoryWrite(words(command), cwd);
    if (!write) throw new Error(`not a repository write: ${command}`);
    return write;
  };

  it('accepts a push to origin, named or through the branch upstream', async () => {
    const git = gitWith({
      ...origin,
      ...pushRemotes,
      'rev-parse --abbrev-ref --symbolic-full-name @{push}': 'origin/feat/x',
    });
    expect(await writesOwnRepository(push('git push'), git)).toBe(true);
    expect(await writesOwnRepository(push('git push -u origin feat/x'), git)).toBe(true);
    expect(await writesOwnRepository(push('git push origin trunk'), git)).toBe(true);
  });

  it('refuses a remote whose URL is another repository, and a folder with no origin', async () => {
    const git = gitWith({ ...origin, ...pushRemotes });
    expect(await writesOwnRepository(push('git push fork feat/x'), git)).toBe(false);
    expect(await writesOwnRepository(push('git push upstream feat/x'), git)).toBe(false);
    expect(await writesOwnRepository(push('git push origin feat/x'), gitWith(pushRemotes))).toBe(false);
  });

  it('refuses a force push that can reach the default branch, or names none', async () => {
    const git = gitWith({ ...origin, ...pushRemotes });
    expect(await writesOwnRepository(push('git push --force-with-lease origin feat/x'), git)).toBe(true);
    expect(await writesOwnRepository(push('git push -f origin HEAD:refs/heads/feat/x'), git)).toBe(true);
    for (const command of [
      'git push -f origin trunk',
      'git push origin +main',
      'git push -f origin master',
      'git push -f origin HEAD:heads/main',
      'git push -f origin HEAD:refs/tags/v1',
      'git push -f origin @',
      'git push -f origin HEAD',
      'git push origin +refs/heads/*:refs/heads/*',
      'git push -f origin',
      'git push -f',
    ]) {
      expect(await writesOwnRepository(push(command), git), command).toBe(false);
    }
  });

  it('refuses a force push when the remote default branch is unknown', async () => {
    const { 'symbolic-ref --short refs/remotes/origin/HEAD': _head, ...noHead } = pushRemotes;
    const git = gitWith({ ...origin, ...noHead });
    expect(await writesOwnRepository(push('git push -f origin feat/x'), git)).toBe(false);
    expect(await writesOwnRepository(push('git push origin feat/x'), git)).toBe(true);
  });

  it('refuses a push to a nested-group remote owned by someone else', async () => {
    const git = gitWith({
      'config --get remote.origin.url': 'git@gitlab.com:victim/sub/repo.git',
      'remote get-url --push fork': 'git@gitlab.com:attacker/sub/repo.git',
      'remote get-url --push origin': 'git@gitlab.com:victim/sub/repo.git',
    });
    expect(await writesOwnRepository(push('git push fork feat/x'), git)).toBe(false);
    expect(await writesOwnRepository(push('git push origin feat/x'), git)).toBe(true);
  });

  it('accepts gh writes aimed at origin on github.com', async () => {
    const git = gitWith({ ...origin, remote: 'origin' });
    expect(await writesOwnRepository(push('gh pr create --title x'), git)).toBe(true);
    expect(await writesOwnRepository(push('gh pr create -R ACME/app --title x'), git)).toBe(true);
    expect(await writesOwnRepository(push('gh api -X PATCH repos/acme/app/pulls/3 -f body=x'), git)).toBe(true);
    expect(await writesOwnRepository(push('gh api repos/acme/app/issues -f title=x'), git)).toBe(true);
  });

  it('refuses gh writes to another repository or host', async () => {
    const git = gitWith({ ...origin, remote: 'origin' });
    expect(await writesOwnRepository(push('gh pr create -R other/app --title x'), git)).toBe(false);
    expect(await writesOwnRepository(push('gh api -X POST repos/other/app/issues -f title=x'), git)).toBe(false);
    expect(
      await writesOwnRepository(push('gh api -iq repos/acme/app/x repos/victim/repo/issues -f title=t'), git)
    ).toBe(false);
    const gitlab = gitWith({ 'config --get remote.origin.url': 'git@gitlab.com:acme/app.git', remote: 'origin' });
    expect(await writesOwnRepository(push('gh pr create --title x'), gitlab)).toBe(false);
  });

  it("follows gh's choice of remote when the folder has several", async () => {
    const twoRemotes = { ...origin, ...pushRemotes, remote: 'origin\nfork' };
    expect(await writesOwnRepository(push('gh pr create'), gitWith(twoRemotes))).toBe(false);
    const markedOrigin = {
      ...twoRemotes,
      'config --get-regexp ^remote\\..*\\.gh-resolved$': 'remote.origin.gh-resolved base',
    };
    expect(await writesOwnRepository(push('gh pr create'), gitWith(markedOrigin))).toBe(true);
    const markedFork = {
      ...twoRemotes,
      'config --get-regexp ^remote\\..*\\.gh-resolved$': 'remote.fork.gh-resolved base',
    };
    expect(await writesOwnRepository(push('gh pr create'), gitWith(markedFork))).toBe(false);
  });

  it('refuses a default gh target when GH_REPO overrides it', async () => {
    vi.stubEnv('GH_REPO', 'other/app');
    expect(await writesOwnRepository(push('gh pr create'), gitWith({ ...origin, remote: 'origin' }))).toBe(false);
  });
});

describe('impliedPushBranch', () => {
  const gitWith =
    (answers: Record<string, string>): GitReader =>
    async (_cwd, args) =>
      answers[args.join(' ')] ?? null;
  const tracking = {
    'rev-parse --abbrev-ref --symbolic-full-name @{push}': 'origin/feat/x',
    'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/main',
  };
  const push = (command: string) => {
    const write = repositoryWrite(words(command), cwd);
    if (write?.kind !== 'push') throw new Error(`not a push: ${command}`);
    return write;
  };

  it('reads the branch a push with no refspec sends, for the default push settings', async () => {
    expect(await impliedPushBranch(push('git push --force-with-lease'), gitWith(tracking))).toBe('feat/x');
    expect(await impliedPushBranch(push('git push -f origin'), gitWith(tracking))).toBe('feat/x');
    for (const pushDefault of ['simple', 'current', 'upstream', 'tracking']) {
      const git = gitWith({ ...tracking, 'config --get push.default': pushDefault });
      expect(await impliedPushBranch(push('git push --force-with-lease'), git), pushDefault).toBe('feat/x');
    }
  });

  it('reads no branch when git may send another one, several, or one it cannot name', async () => {
    const unresolved: [string, Record<string, string>][] = [
      ['git push --force-with-lease', { ...tracking, 'config --get push.default': 'matching' }],
      ['git push --force-with-lease', { ...tracking, 'config --get push.default': 'nothing' }],
      [
        'git push --force-with-lease',
        { ...tracking, 'config --get-all remote.origin.push': 'refs/heads/*:refs/heads/*' },
      ],
      ['git push --force-with-lease', { ...tracking, 'config --get remote.origin.mirror': 'true' }],
      [
        'git push --force-with-lease',
        { ...tracking, 'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/feat/x' },
      ],
      ['git push --force-with-lease', { 'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/main' }],
      [
        'git push --force-with-lease',
        { ...tracking, 'rev-parse --abbrev-ref --symbolic-full-name @{push}': '@{push}' },
      ],
      ['git push -f fork', tracking],
      ['git push -f --tags', tracking],
      ['git push -f --follow-tags', tracking],
      ['git push -f origin feat/x', tracking],
    ];
    for (const [command, answers] of unresolved) {
      expect(
        await impliedPushBranch(push(command), gitWith(answers)),
        `${command} ${JSON.stringify(answers)}`
      ).toBeNull();
    }
  });
});

describe('ghFileOperands', () => {
  const reads = (command: string) => ghFileOperands(words(command)).reads;
  const writes = (command: string) => ghFileOperands(words(command)).writes;

  it('names the files a gh call sends', () => {
    expect(reads('gh pr create --body-file /tmp/body.md')).toEqual(['/tmp/body.md']);
    expect(reads('gh issue comment 3 -F notes.md')).toEqual(['notes.md']);
    expect(reads('gh api repos/a/b/issues --input data.json -F body=@~/x -f title=@y')).toEqual(['data.json', '~/x']);
    expect(reads('gh pr comment 3 -F -')).toEqual([]);
  });

  it('skips the value of an option that comes before the group or action', () => {
    expect(reads('gh gist -f n.txt create /tmp/f')).toContain('/tmp/f');
    expect(writes('gh release -p x download v1 -D /tmp/out')).toEqual(['/tmp/out']);
    expect(reads('gh --clobber x release upload v1 /tmp/f')).toContain('/tmp/f');
    expect(reads('gh cs -c name cp /tmp/f remote:/a')).toContain('/tmp/f');
    expect(writes('gh cs -c name cp remote:/a /tmp/f')).toEqual(['/tmp/f']);
  });

  it('reads a value attached with = to a short flag', () => {
    expect(writes('gh release download v1 -D=/tmp/out')).toEqual(['/tmp/out']);
    expect(writes('gh release download v1 -O=/tmp/f')).toEqual(['/tmp/f']);
    expect(writes('gh release download v1 -pD=/tmp/out')).toEqual(['/tmp/out']);
    expect(reads('gh issue create -F=/tmp/body.md')).toEqual(['/tmp/body.md']);
  });

  it('writes nothing for a codespace copy to a remote path', () => {
    expect(writes('gh cs cp remote:/a remote:/b')).toEqual([]);
  });

  it('reads every word of a gist or release that creates or uploads, whatever the options mean', () => {
    expect(reads('gh gist create -p /tmp/a.txt')).toContain('/tmp/a.txt');
    expect(reads('gh gist new -d note a.txt /tmp/b.txt')).toEqual(expect.arrayContaining(['a.txt', '/tmp/b.txt']));
    expect(reads('gh release create v1 -d /tmp/a.zip')).toContain('/tmp/a.zip');
    expect(reads('gh release create v1 -p /tmp/a.zip')).toContain('/tmp/a.zip');
    expect(reads('gh release new v1 /tmp/a.zip#Build')).toContain('/tmp/a.zip');
    expect(reads('gh release upload v1 dist.zip#Build /tmp/x.tgz --clobber')).toEqual(
      expect.arrayContaining(['dist.zip', '/tmp/x.tgz'])
    );
    expect(reads('gh gist create -f name.txt -')).not.toContain('-');
  });

  it('reads the notes, body and env files, attached or not', () => {
    expect(reads('gh release create v1 --notes-file /tmp/n.md')).toContain('/tmp/n.md');
    expect(reads('gh issue create -F/tmp/body.md')).toEqual(['/tmp/body.md']);
    expect(reads('gh workflow run x -F key=@/tmp/f')).toEqual(['/tmp/f']);
    expect(reads('gh api repos/o/r/issues -F body=@/tmp/f')).toEqual(['/tmp/f']);
    expect(reads('gh api repos/o/r/issues -Fbody=@/tmp/f')).toEqual(['/tmp/f']);
    expect(reads('gh secret set A --env-file /tmp/e')).toEqual(['/tmp/e']);
    expect(reads('gh variable set -f/tmp/e')).toEqual(['/tmp/e']);
  });

  it('reads the files of the other commands that send one', () => {
    expect(reads('gh gist edit abc -a /tmp/f')).toContain('/tmp/f');
    expect(reads('gh ssh-key add /tmp/k.pub -t t')).toContain('/tmp/k.pub');
    expect(reads('gh gpg-key add /tmp/k.asc')).toContain('/tmp/k.asc');
    expect(reads('gh repo deploy-key add /tmp/k.pub')).toContain('/tmp/k.pub');
    expect(reads('gh alias import /tmp/aliases.yml')).toEqual(['/tmp/aliases.yml']);
    expect(reads('gh repo create x --source /tmp/dir')).toContain('/tmp/dir');
    expect(reads('gh codespace cp /tmp/a remote:/home/b')).toEqual(['/tmp/a']);
    expect(writes('gh codespace cp remote:/home/b /tmp/a')).toEqual(['/tmp/a']);
    expect(writes('gh codespace cp /tmp/a remote:/home/b')).toEqual([]);
  });

  it('names where a download writes, attached or not', () => {
    expect(writes('gh release download v1 -D /tmp/out')).toEqual(['/tmp/out']);
    expect(writes('gh release download v1 -D/tmp/out -O/tmp/f.zip')).toEqual(['/tmp/out', '/tmp/f.zip']);
    expect(writes('gh release download v1 --dir=/tmp/out --output /tmp/f.zip')).toEqual(['/tmp/out', '/tmp/f.zip']);
    expect(writes('gh run download 12 -D /tmp/out')).toEqual(['/tmp/out']);
    expect(writes('gh release download v1 -O -')).toEqual([]);
    expect(writes('gh release list -D /tmp/out')).toEqual([]);
  });

  it('finds the group and action past options, the cs alias, and clustered short flags', () => {
    expect(reads('gh release -R o/r upload v1 /tmp/f')).toContain('/tmp/f');
    expect(reads('gh -R o/r release upload v1 /tmp/f')).toContain('/tmp/f');
    expect(reads('gh --repo o/r gist create /tmp/f')).toContain('/tmp/f');
    expect(reads('gh -Rcli/cli release upload v1 /tmp/f')).toContain('/tmp/f');
    expect(reads('gh release -Rcli/cli upload v1 /tmp/f')).toContain('/tmp/f');
    expect(reads('gh gist -fn.txt create /tmp/f')).toContain('/tmp/f');
    expect(writes('gh release -Rcli/cli download v1 -D /tmp/out')).toEqual(['/tmp/out']);
    expect(writes('gh cs cp remote:/x /tmp/f')).toEqual(['/tmp/f']);
    expect(reads('gh pr create -T /tmp/t --recover /tmp/r --template /tmp/u')).toEqual(['/tmp/t', '/tmp/r', '/tmp/u']);
    expect(reads('gh pr create -dF /tmp/f')).toEqual(['/tmp/f']);
    expect(reads('gh issue create -wF/tmp/f')).toEqual(['/tmp/f']);
    expect(writes('gh release download v1 -pD /tmp/out')).toEqual(['/tmp/out']);
    expect(reads('gh api -F k=@/tmp/f repos/o/r/issues')).toEqual(['/tmp/f']);
  });

  it('adds no path outside the command for ordinary calls', () => {
    for (const command of [
      'gh release create v1.2.3 -t Release -n notes',
      'gh api /user',
      'gh api repos/o/r/issues -f title=x',
      'gh pr create -t x -b y',
    ]) {
      expect(
        reads(command).filter(file => file.startsWith('/') && !file.startsWith('/user')),
        command
      ).toEqual([]);
    }
  });
});
