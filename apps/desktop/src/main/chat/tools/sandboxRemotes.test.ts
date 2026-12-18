import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { githubUrlsRewritten, gitRemoteUrlsFor } from './sandboxRemotes';
import { githubLoginUse, namedGitRemote, networkNeed, proxyDeferral } from './sandboxRouting';
import { scanShell } from './shellScan';

const ALLOWED = [{ host: 'github.com' }];
let root = '';
// The scan reads any GIT_CONFIG* or GIT_DIR-style variable as config it cannot read (shellScan.ts aliasEnvironment),
// which leaves every part unresolved, so the fixtures run without the ones the test runner's own shell may set.
const AMBIENT_GIT = /^GIT_(CONFIG|DIR$|WORK_TREE$|INDEX_FILE$|COMMON_DIR$)/i;
const hiddenEnv: Record<string, string | undefined> = {};

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });

/** A repository at `root/<name>` with the given remotes (name to URL). */
const repository = (name: string, remotes: Record<string, string>): string => {
  const folder = join(root, name);
  mkdirSync(folder, { recursive: true });
  git(folder, 'init', '-q');
  for (const [remote, url] of Object.entries(remotes)) git(folder, 'remote', 'add', remote, url);
  return folder;
};

async function classify(command: string, cwd: string, allowed = ALLOWED) {
  const scan = await scanShell(command, cwd, [root]);
  if (!scan) throw new Error('scan failed');
  const urls = await gitRemoteUrlsFor(scan, allowed);
  return {
    need: networkNeed(scan, urls),
    login: githubLoginUse(scan, urls),
    deferral: (github: boolean) => proxyDeferral(scan, [root], { github }, {}, '/h', urls),
    onMain: networkNeed(scan),
  };
}

beforeAll(() => {
  for (const name of Object.keys(process.env).filter(key => AMBIENT_GIT.test(key))) {
    hiddenEnv[name] = process.env[name];
    delete process.env[name];
  }
  root = realpathSync(mkdtempSync(join(tmpdir(), 'remotes-')));
  repository('app', {
    origin: 'https://github.com/o/r.git',
    fork: 'git@github.com:me/r.git',
    corp: 'git@git.example.com:o/r.git',
    other: 'https://example.org/o/r.git',
  });
  git(join(root, 'app'), 'config', 'alias.co', 'checkout');
  const group = repository('group', { origin: 'https://github.com/o/r.git', up: 'https://github.com/o/u.git' });
  git(group, 'config', 'remotes.origin', 'origin up');
  repository('app/nsub', { origin: 'https://example.org/x/y.git' });
  repository('app/gsub', { origin: 'https://github.com/x/y.git' });
  const rewritten = repository('rewritten', { origin: 'https://github.com/o/r.git' });
  git(rewritten, 'config', 'url.https://elsewhere.example/.insteadOf', 'https://github.com/');
  const toSsh = repository('tossh', { origin: 'https://github.com/o/r.git' });
  git(toSsh, 'config', 'url.git@github.com:.insteadOf', 'https://github.com/');
  git(repository('proxied', { origin: 'https://github.com/o/r.git' }), 'config', 'remote.origin.proxy', 'http://x:1');
  const upstream = repository('upstream', { origin: 'https://github.com/o/r.git', fork: 'git@github.com:me/r.git' });
  const branch = git(upstream, 'symbolic-ref', '--short', '-q', 'HEAD').toString().trim();
  git(upstream, 'config', `branch.${branch}.remote`, 'fork');
  const fetchAll = repository('fetchall', {
    origin: 'https://github.com/o/r.git',
    other: 'https://example.org/o/r.git',
  });
  git(fetchAll, 'config', 'fetch.all', 'true');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  Object.assign(process.env, hiddenEnv);
});

describe('git remote names resolved for the proxy route', () => {
  const app = () => join(root, 'app');

  it('resolves origin, a second remote and an implied remote', async () => {
    expect(await classify('git fetch origin', app())).toMatchObject({
      need: 'proxyable',
      login: 'optional',
      onMain: 'not-proxyable',
    });
    expect(await classify('git fetch fork', app())).toMatchObject({ need: 'proxyable', login: 'required' });
    expect(await classify('git ls-remote origin', app())).toMatchObject({ need: 'proxyable' });
    expect(await classify('git pull --ff-only origin main', app())).toMatchObject({ need: 'proxyable' });
    expect(await classify('git fetch', app())).toMatchObject({ need: 'proxyable', login: 'optional' });
    expect(await classify('git fetch', join(root, 'upstream'))).toMatchObject({ need: 'proxyable', login: 'required' });
  });

  it("keeps an unknown name, a non-GitHub ssh remote, an unlisted host and push on today's route", async () => {
    for (const command of [
      'git fetch nowhere',
      'git fetch corp',
      'git fetch other',
      'git push origin main',
      'git push',
    ]) {
      expect(await classify(command, app()), command).toMatchObject({ need: 'not-proxyable', login: 'none' });
    }
  });

  it('places each part in the folder the scan says it runs in', async () => {
    expect((await classify('git fetch origin', app())).need).toBe('proxyable');
    for (const command of [
      'git -C nsub fetch origin',
      'cd nsub; git fetch origin',
      'pushd nsub && git fetch origin',
      '(cd nsub && git fetch origin)',
      'cd nsub\ngit fetch origin',
      'cd nsub && git fetch origin',
    ]) {
      expect((await classify(command, app())).need, command).toBe('not-proxyable');
    }
    expect((await classify('cd gsub && git fetch origin', app())).need).toBe('proxyable');
    expect((await classify('git -C gsub fetch origin', app())).need).toBe('proxyable');
    expect((await classify('git -C gsub fetch origin && git fetch origin', app())).need).toBe('proxyable');
    for (const command of [
      'cd $HOME && git fetch origin',
      'cd "$X" && git fetch origin',
      'git --git-dir=nsub/.git fetch origin',
    ]) {
      expect((await classify(command, app())).need, command).toBe('not-proxyable');
    }
  });

  it('uses the URL git uses after insteadOf rewrites', async () => {
    expect((await classify('git fetch origin', join(root, 'rewritten'))).need).toBe('not-proxyable');
    expect(await classify('git fetch origin', join(root, 'tossh'))).toMatchObject({
      need: 'proxyable',
      login: 'required',
    });
  });

  it('tells when a folder git runs in rewrites github.com URLs', async () => {
    const rewritten = async (command: string, cwd: string) => {
      const scan = await scanShell(command, cwd, [root]);
      if (!scan) throw new Error('scan failed');
      return githubUrlsRewritten(scan);
    };
    expect(await rewritten('git fetch origin', join(root, 'tossh'))).toBe(true);
    expect(await rewritten('git fetch origin', join(root, 'rewritten'))).toBe(true);
    expect(await rewritten('git fetch origin', join(root, 'proxied'))).toBe(true);
    expect(await rewritten('git fetch origin && git log', app())).toBe(false);
  });

  it('still resolves a remote after a gh read or jq', async () => {
    for (const command of ['gh pr view 1 && git fetch origin', 'gh pr view 1 | jq .title && git fetch']) {
      expect((await classify(command, app())).need, command).toBe('proxyable');
    }
    expect((await classify('gh repo set-default x/y && git fetch', app())).need).toBe('not-proxyable');
  });

  it('resolves an implied remote only when nothing earlier could change the branch', async () => {
    expect((await classify('git status && git fetch', app())).need).toBe('proxyable');
    for (const command of [
      'git checkout other && git fetch',
      'git switch -c x && git pull',
      'git reset --hard HEAD~1 && git fetch',
      'git rebase main && git fetch',
      'git branch -u fork && git fetch',
      'gh pr checkout 5 && git fetch',
    ]) {
      expect((await classify(command, app())).need, command).toBe('not-proxyable');
    }
    expect((await classify('git status && git fetch origin', app())).need).toBe('proxyable');
  });

  it("keeps a part on today's route when an earlier part could change a remote", async () => {
    for (const command of [
      'git remote set-url origin https://example.org/z.git && git fetch origin',
      'git config remote.origin.url https://example.org/z.git && git fetch origin',
    ]) {
      expect((await classify(command, app())).need, command).toBe('not-proxyable');
    }
  });

  it('gives the login only when the URL git will use is a GitHub one, and defers a GitHub ssh remote without it', async () => {
    const ssh = await classify('git fetch fork', app());
    expect(ssh.deferral(false)).toBe('gh-credentials');
    expect(ssh.deferral(true)).toBeNull();
    expect((await classify('git fetch origin', app())).deferral(false)).toBeNull();
    expect((await classify('git fetch other', app())).login).toBe('none');
    expect((await classify('git fetch origin', join(root, 'rewritten'))).login).toBe('none');
  });

  it('classifies a call that names no remote name as on main', async () => {
    for (const command of [
      'git fetch https://github.com/o/r.git',
      'git fetch git@gitlab.com:o/r.git',
      'git status',
      'curl https://example.com',
    ]) {
      const result = await classify(command, app());
      expect(result.need, command).toBe(result.onMain);
      expect(result.login, command).toBe(githubLoginUse((await scanShell(command, app(), [root])) as never));
    }
  });

  it('gives no folder to a git part once the call has a backgrounded part', async () => {
    const sub = join(root, 'app/nsub');
    expect((await classify('cd ../gsub && git fetch origin', sub)).need).toBe('proxyable');
    for (const command of [
      'cd ../gsub & git fetch origin',
      'cd ../gsub >/dev/null & git fetch origin',
      '{ cd ../gsub; } & git fetch origin',
      'git fetch origin & git fetch origin',
    ]) {
      expect((await classify(command, sub)).need, command).toBe('not-proxyable');
    }
  });

  it('resolves an implied remote only after git forms that cannot change the branch or a remote', async () => {
    for (const command of [
      'git co other && git fetch',
      'git symbolic-ref HEAD refs/heads/other && git fetch',
      'git unknownword && git fetch',
    ]) {
      expect((await classify(command, app())).need, command).toBe('not-proxyable');
    }
    for (const command of ['git log -1 && git fetch', 'git diff && git fetch', 'git fetch origin && git fetch']) {
      expect((await classify(command, app())).need, command).toBe('proxyable');
    }
    expect((await classify('git co other && git fetch origin', app())).need).toBe('not-proxyable');
  });

  it("keeps a fetch or pull with an option after the remote on today's route", async () => {
    for (const command of [
      'git fetch origin --multiple fork',
      'git fetch -v origin --multiple fork',
      'git pull origin main --recurse-submodules',
      'git fetch origin --all',
    ]) {
      expect((await classify(command, app())).need, command).toBe('not-proxyable');
    }
    expect((await classify('git fetch -v --prune origin main', app())).need).toBe('proxyable');
  });

  it("keeps a remote group on today's route, named or implied", async () => {
    const folder = join(root, 'group');
    expect((await classify('git fetch origin', folder)).need).toBe('not-proxyable');
    expect((await classify('git fetch', folder)).need).toBe('not-proxyable');
    expect((await classify('git fetch up', folder)).need).toBe('proxyable');
  });

  it("keeps a bare fetch on today's route when fetch.all makes it contact every remote", async () => {
    const folder = join(root, 'fetchall');
    expect((await classify('git fetch', folder)).need).toBe('not-proxyable');
    expect((await classify('git fetch origin', folder)).need).toBe('proxyable');
  });

  it('gives no folder to a git part in a repeated body that may change folder', async () => {
    for (const command of [
      'while true; do git fetch origin; cd nsub; done',
      'while true; do git pull; cd nsub; done',
      'while true; do git fetch; cd nsub; done',
      'until false; do git fetch origin; cd nsub; done',
      'for i in 1 2; do git fetch origin; cd nsub; done',
    ]) {
      expect((await classify(command, app())).need, command).toBe('not-proxyable');
    }
  });

  it('leaves a later remote unresolved after an earlier git part whose words bash may expand', async () => {
    const resolvedCounts: number[] = [];
    for (const command of [
      'git stash {branch,other2} && git fetch',
      'git stash b[r]anch other2; git pull',
      'git {checkout,x} other2 && git fetch',
      'git status "$X" && git fetch',
    ]) {
      const scan = await scanShell(command, app(), [root]);
      if (!scan) throw new Error('scan failed');
      resolvedCounts.push((await gitRemoteUrlsFor(scan, ALLOWED)).size);
    }
    expect(resolvedCounts).toEqual([0, 0, 0, 0]);
  });

  it('still resolves a remote after an earlier plain read-only git part', async () => {
    for (const command of ['git status && git fetch origin', 'git log --oneline -5 && git fetch origin']) {
      const scan = await scanShell(command, app(), [root]);
      if (!scan) throw new Error('scan failed');
      expect((await gitRemoteUrlsFor(scan, ALLOWED)).size, command).toBe(1);
    }
  });

  it('treats git stash branch as a branch change', async () => {
    expect((await classify('git stash list && git fetch', app())).need).toBe('proxyable');
    expect((await classify('git stash branch other2 && git fetch', app())).need).toBe('not-proxyable');
  });

  it('reads quoted and escaped words as bash does when looking for stash branch', async () => {
    for (const command of [
      'git stash "branch" other2 && git fetch',
      "git stash 'branch' other2; git pull",
      'git "stash" "branch" other2 && git fetch',
      'git stash b\\ranch other2 && git fetch',
    ]) {
      expect((await classify(command, app())).need, command).toBe('not-proxyable');
    }
  });

  it('never resolves a remote from words that carry quotes or escapes', () => {
    for (const args of [
      ['fetch', 'origin', "'--multiple'"],
      ['fetch', '"origin"'],
      ['"fetch"', 'origin'],
      ['fetch', '-"-multiple"', 'origin'],
      ['fetch', 'origin', '\\--multiple'],
    ]) {
      expect(namedGitRemote(args), args.join(' ')).toBeNull();
    }
    expect(namedGitRemote(['fetch', 'origin'])).toEqual({ name: 'origin' });
  });

  it('never resolves a remote from words bash expands (braces, globs)', () => {
    for (const args of [
      ['fetch', 'origin', '{--multiple,upstream}'],
      ['fetch', 'origin', '[-]-multiple'],
      ['fetch', 'origin', '?-multiple'],
      ['fetch', '{origin,upstream}'],
      ['fetch', 'orig*'],
      ['{fetch,pull}', 'origin'],
    ]) {
      expect(namedGitRemote(args), args.join(' ')).toBeNull();
    }
  });

  it('still resolves plain remote and refspec words', () => {
    expect(namedGitRemote(['fetch', 'origin'])).toEqual({ name: 'origin' });
    expect(namedGitRemote(['fetch', 'origin', 'main:refs/remotes/origin/main'])).toEqual({ name: 'origin' });
  });
});
