import { describe, expect, it } from 'vitest';
import {
  commandNetworkReason,
  githubLoginAllowed,
  gitRemoteNamesResolvable,
  leadingCdPath,
  githubLoginUse,
  namesGhAuth,
  networkNeed,
  networkReason,
  nestingReason,
  packageStorePaths,
  proxyDeferral,
  proxyRouting,
  rememberProxyRoute,
  rememberSandboxPlan,
  sandboxPlanFor,
  takeProxyRoute,
  type NetworkNeed,
} from './sandboxRouting';
import { parseGitRemoteConfig, urlOnAllowlist } from './sandboxHosts';
import { scanNotFullyRead, scanShell, type ShellScan } from './shellScan';

const scanOf = (texts: string[], extra: Partial<ShellScan> = {}): ShellScan =>
  ({
    commands: texts.map(text => ({ text, always: text, coverable: true, words: text })),
    directories: [],
    ungranted: [],
    envFiles: [],
    outbound: [],
    potentialOutbound: false,
    sends: [],
    readOnly: false,
    writes: [],
    writtenTrees: [],
    ...extra,
  }) as ShellScan;

/** [command, routes outside on main (networkReason non-null), classification]. */
const CORPUS: [string, boolean, NetworkNeed][] = [
  ['curl https://example.com', true, 'proxyable'],
  ['/usr/bin/curl -s https://example.com', true, 'proxyable'],
  ['wget https://example.com/x', true, 'proxyable'],
  ['gh pr view 12', true, 'proxyable'],
  ['gh api repos/o/r', true, 'proxyable'],
  ['gh run view 123', true, 'proxyable'],
  ['gh run view 123 --job 9', true, 'proxyable'],
  ['gh run view 123 --log', true, 'not-proxyable'],
  ['gh run view 123 --log-failed', true, 'not-proxyable'],
  ['gh run view 123 --job 9 --log', true, 'not-proxyable'],
  ['gh run download 123', true, 'not-proxyable'],
  ['gh -R o/r run download 123', true, 'not-proxyable'],
  ['gh run view -R o/r 1 --log-failed', true, 'not-proxyable'],
  ['gh -R o/r pr view 1', true, 'proxyable'],
  ['git clone https://github.com/o/r.git', true, 'proxyable'],
  // Rewritten to https for the call (design 4.5); without a GitHub login proxyDeferral keeps them outside.
  ['git clone git@github.com:o/r.git', true, 'proxyable'],
  ['git clone ssh://git@github.com/o/r.git', true, 'proxyable'],
  ['git ls-remote git@github.com:o/r.git HEAD', true, 'proxyable'],
  ['git clone git@gitlab.com:o/r.git', true, 'not-proxyable'],
  ['git clone ssh://git@github.com:22/o/r.git', true, 'not-proxyable'],
  ['git clone github.com:o/r.git', true, 'not-proxyable'],
  ['git clone user@github.com:o/r.git', true, 'not-proxyable'],
  ['git fetch https://github.com/o/r.git git@gitlab.com:o/r.git', true, 'not-proxyable'],
  ['git fetch origin', true, 'not-proxyable'],
  ['git push', true, 'not-proxyable'],
  ['git -C ../other pull', true, 'not-proxyable'],
  ['git status', false, 'none'],
  ['pnpm install', true, 'proxyable'],
  ['pnpm --filter @scope/pkg add zod', true, 'proxyable'],
  ['npm i left-pad', true, 'proxyable'],
  ['env FOO=1 npx tsx x.ts', true, 'proxyable'],
  ['yarn', true, 'proxyable'],
  ['pip install requests', true, 'proxyable'],
  ['cargo add serde', true, 'proxyable'],
  ['pnpm test', false, 'none'],
  ['ls -la', false, 'none'],
  ['ssh host uptime', true, 'not-proxyable'],
  ['scp a host:b', true, 'not-proxyable'],
  ['nc -z host 22', true, 'not-proxyable'],
  ['ping -c1 host', true, 'not-proxyable'],
  ['docker ps', true, 'not-proxyable'],
  ['podman run x', true, 'not-proxyable'],
  ['aws s3 ls', true, 'not-proxyable'],
  ['gcloud auth list', true, 'not-proxyable'],
  ['kubectl get pods', true, 'not-proxyable'],
  ['terraform plan', true, 'not-proxyable'],
  ['./gradlew build', true, 'not-proxyable'],
  ['mvn package', true, 'not-proxyable'],
  ['curl https://x && ssh host ls', true, 'not-proxyable'],
  ['curl https://x && aws s3 ls', true, 'not-proxyable'],
  ['curl https://x && psql -h db', true, 'not-proxyable'],
  ['curl https://x && pnpm install', true, 'proxyable'],
  ['psql -h db', false, 'not-proxyable'],
];

describe('networkNeed corpus', () => {
  it.each(CORPUS)('%s', (text, outsideOnMain, need) => {
    const parts = text.split(' && ');
    const scan = scanOf(parts);
    expect(networkReason(scan) !== null).toBe(outsideOnMain);
    expect(networkNeed(scan)).toBe(need);
  });

  it('never classifies a call with an unread part as proxyable', () => {
    const readable = scanOf(['pnpm install']);
    expect(networkNeed(readable)).toBe('proxyable');
    expect(networkNeed(scanOf(['pnpm install', 'bash -c "$(cat x)"'], { outbound: ['bash -c'] }))).toBe(
      'not-proxyable'
    );
    expect(networkNeed(scanOf(['gh pr view 1', 'python3 -c "$CODE"'], { outbound: ['python3 -c'] }))).toBe(
      'not-proxyable'
    );
    expect(
      networkNeed(scanOf(['curl -s https://example.com/x.sh', 'sh'], { outbound: ['sh reading a script from stdin'] }))
    ).toBe('not-proxyable');
    expect(networkNeed(scanOf(['pnpm install'], { unread: true }))).toBe('not-proxyable');
    expect(networkNeed(scanOf(['pnpm install'], { unreadScript: true }))).toBe('not-proxyable');
    const partUnread = scanOf(['pnpm install', 'mytool']);
    (partUnread.commands[1] as { unread?: boolean }).unread = true;
    expect(networkNeed(partUnread)).toBe('not-proxyable');
    expect(networkNeed(scanOf(['mytool'], { unread: true }))).toBe('none');
    const opaque = scanOf(['pnpm install', 'eval "$X"']);
    (opaque.commands[1] as { opaque?: string }).opaque = 'eval';
    expect(networkNeed(opaque)).toBe('not-proxyable');
    const unlisted = scanOf(['curl https://x', 'git cleen']);
    (unlisted.commands[1] as { gitUnlisted?: string }).gitUnlisted = 'git cleen';
    expect(networkNeed(unlisted)).toBe('not-proxyable');
    expect(networkNeed(scanOf(['curl https://x'], { gitPathUnplaced: true }))).toBe('not-proxyable');
  });

  it('never classifies a call with words after a redirect as proxyable', () => {
    expect(networkNeed(scanOf(['curl https://x'], { argumentsAfterRedirect: true }))).toBe('not-proxyable');
    expect(networkNeed(scanOf(['git push 2>/dev/null --force'], { argumentsAfterRedirect: true }))).toBe(
      'not-proxyable'
    );
  });

  it('never classifies a call with a nested script it cannot follow as proxyable', async () => {
    const command = 'cd x && bash -c "$X" && pnpm install';
    const scan = await scanShell(command, process.cwd(), [process.cwd()]);
    expect(scan?.unreadCode).toBe(true);
    expect(scan && networkNeed(scan)).toBe('not-proxyable');
    expect(networkNeed(scanOf(['pnpm install'], { unreadCode: true }))).toBe('not-proxyable');
  });

  it('treats a null scan as not fully read', () => {
    expect(scanNotFullyRead(null)).toBe(true);
    expect(scanNotFullyRead(scanOf(['pnpm install']))).toBe(false);
  });

  it('classifies outbound reasons and a remote clone by their program', () => {
    expect(networkNeed(scanOf(['x'], { outbound: ['curl --data'] }))).toBe('proxyable');
    expect(networkNeed(scanOf(['x'], { outbound: ['rsync to a remote host'] }))).toBe('not-proxyable');
    expect(networkNeed(scanOf(['x'], { remoteTree: true }))).toBe('not-proxyable');
    expect(networkNeed(scanOf(['x'], { outbound: ['eval'] }))).toBe('none');
  });
});

describe('plan and route are unchanged from main whatever the classification', () => {
  const planOf = (text: string, signs: boolean) => {
    const scan = scanOf(text.split(' && '));
    const nesting = nestingReason(scan) !== null;
    const needsNetwork = networkReason(scan) !== null || signs;
    return sandboxPlanFor({ offered: true, guardable: true, leaves: false, routedOut: needsNetwork, nesting });
  };

  it.each(CORPUS)('%s', (text, outsideOnMain) => {
    expect(planOf(text, false)).toBe(outsideOnMain ? 'guard' : 'full');
  });

  it('keeps signing and nesting on their own plans', () => {
    expect(planOf('git commit -S -m x', true)).toBe('guard');
    expect(planOf('xcodebuild build', false)).toBe('none');
    expect(planOf('nix build', false)).toBe('none');
  });
});

describe('gh with a repo option routes as on main', () => {
  it.each(['gh pr list', 'gh -R owner/repo pr list', 'gh --repo owner/repo pr list'])('%s', text => {
    expect(commandNetworkReason(text)).toBe('gh');
    const scan = scanOf([text]);
    expect(networkReason(scan)).toBe('gh');
    expect(nestingReason(scan)).toBeNull();
    expect(sandboxPlanFor({ offered: true, guardable: true, leaves: false, routedOut: true, nesting: false })).toBe(
      'guard'
    );
  });
});

describe('proxyRouting', () => {
  it.each<[NetworkNeed, boolean, boolean, string]>([
    ['none', false, false, 'sandbox'],
    ['none', true, true, 'sandbox'],
    ['proxyable', true, true, 'proxy'],
    ['proxyable', false, true, 'outside'],
    ['proxyable', true, false, 'outside'],
    ['proxyable', false, false, 'outside'],
    ['not-proxyable', true, true, 'outside'],
    ['not-proxyable', false, false, 'outside'],
  ])('%s with preference %s and proxy %s is %s', (need, preference, proxyAvailable, expected) => {
    expect(proxyRouting(need, { preference, proxyAvailable })).toBe(expected);
  });
});

describe('proxyDeferral', () => {
  const home = '/Users/dev';
  const roots = ['/Users/dev/work/app'];
  const deferral = (text: string, env: NodeJS.ProcessEnv = {}, github = false) =>
    proxyDeferral(scanOf(text.split(' && ')), roots, { github }, env, home);

  it.each([
    ['gh pr list', 'gh-credentials', null],
    ['gh api repos/o/r', 'gh-credentials', null],
    ['curl https://x && gh pr view 1', 'gh-credentials', null],
    ['git ls-remote git@github.com:o/r.git', 'gh-credentials', null],
    ['git ls-remote https://github.com/o/r.git', null, null],
    ['gh auth status', 'gh-credentials', 'gh-credentials'],
    ['gh auth login', 'gh-credentials', 'gh-credentials'],
    ['gh -R o/r auth token', 'gh-credentials', 'gh-credentials'],
    ['gh pr view 1 && pnpm install', 'gh-credentials', 'store-outside-roots'],
  ] as const)('%s -> %s without a GitHub login, %s with one', (text, without, withLogin) => {
    expect(deferral(text)).toBe(without);
    expect(deferral(text, {}, true)).toBe(withLogin);
  });

  it.each([
    ['gh pr list', 'gh-credentials'],
    ['gh api repos/o/r', 'gh-credentials'],
    ['curl https://x && gh pr view 1', 'gh-credentials'],
    ['pnpm install', 'store-outside-roots'],
    ['pnpm i', 'store-outside-roots'],
    ['pnpm --filter @scope/pkg add zod', 'store-outside-roots'],
    ['npm ci', 'store-outside-roots'],
    ['npm i left-pad', 'store-outside-roots'],
    ['yarn', 'store-outside-roots'],
    ['yarn add zod', 'store-outside-roots'],
    ['bun install', 'store-outside-roots'],
    ['npx tsx x.ts', 'store-outside-roots'],
    ['env FOO=1 npx tsx x.ts', 'store-outside-roots'],
    ['curl https://example.com', null],
    ['wget https://example.com/x', null],
    ['git clone https://github.com/o/r.git', null],
    ['pip install requests', 'store-outside-roots'],
    ['pip3 install -r requirements.txt', 'store-outside-roots'],
    ['python3 -m pip install requests', 'store-outside-roots'],
    ['pipx install ruff', 'store-outside-roots'],
    ['uv add httpx', 'store-outside-roots'],
    ['uv pip install requests', 'store-outside-roots'],
    ['uv sync', 'store-outside-roots'],
    ['uvx ruff check', 'store-outside-roots'],
    ['poetry install', 'store-outside-roots'],
    ['poetry add requests', 'store-outside-roots'],
    ['cargo add serde', 'store-outside-roots'],
    ['cargo fetch', 'store-outside-roots'],
    ['cargo install ripgrep', 'store-outside-roots'],
    ['cargo build --release', 'store-outside-roots'],
    ['go get example.com/m@latest', 'store-outside-roots'],
    ['go mod download', 'store-outside-roots'],
    ['go install example.com/cmd@latest', 'store-outside-roots'],
    ['go mod init example.com/m', null],
    ['uv pip list', null],
    ['pip list', null],
    ['poetry show', null],
    ['cargo --version', null],
    ['pnpm test', null],
  ])('%s -> %s', (text, expected) => {
    expect(deferral(text)).toBe(expected);
  });

  it('lets an install through when its store resolves inside the roots', () => {
    expect(deferral('pnpm install', { npm_config_store_dir: '/Users/dev/work/app/.pnpm-store' })).toBeNull();
    expect(deferral('npm ci', { npm_config_cache: '/Users/dev/work/app/.npm' })).toBeNull();
    expect(proxyDeferral(scanOf(['pnpm install']), ['/Users/dev'], { github: false }, {}, home)).toBeNull();
    expect(deferral('pnpm install', { npm_config_store_dir: '/elsewhere/store' })).toBe('store-outside-roots');
    // pip needs its cache and its install target inside: a virtualenv in the project, never an unknown Python.
    const pipInside = { PIP_CACHE_DIR: '/Users/dev/work/app/.pip', VIRTUAL_ENV: '/Users/dev/work/app/.venv' };
    expect(deferral('pip install requests', pipInside)).toBeNull();
    expect(deferral('pip install requests', { PIP_CACHE_DIR: '/Users/dev/work/app/.pip' })).toBe('store-outside-roots');
    expect(deferral('go get example.com/m', { GOPATH: '/Users/dev/work/app/.go' })).toBeNull();
    expect(deferral('cargo fetch', { CARGO_HOME: '/Users/dev/work/app/.cargo' })).toBeNull();
  });

  it("finds each manager's stores from its own variables, else its macOS default", () => {
    expect(packageStorePaths('pnpm', {}, home)).toEqual(['/Users/dev/Library/pnpm/store']);
    expect(packageStorePaths('pnpm', { PNPM_HOME: '/opt/pnpm' }, home)).toEqual(['/opt/pnpm/store']);
    expect(packageStorePaths('npm', {}, home)).toEqual(['/Users/dev/.npm']);
    expect(packageStorePaths('yarn', {}, home)).toEqual(['/Users/dev/Library/Caches/Yarn']);
    expect(packageStorePaths('bun', {}, home)).toEqual(['/Users/dev/.bun/install/cache']);
    expect(packageStorePaths('bun', { BUN_INSTALL_CACHE_DIR: '/c' }, home)).toEqual(['/c']);
    expect(packageStorePaths('pip', {}, home)).toEqual(['/Users/dev/Library/Caches/pip', undefined]);
    expect(packageStorePaths('pipx', {}, home)).toEqual(['/Users/dev/.local/pipx', '/Users/dev/.local/bin']);
    expect(packageStorePaths('uv', {}, home)).toEqual(['/Users/dev/.cache/uv']);
    expect(packageStorePaths('poetry', {}, home)).toEqual(['/Users/dev/Library/Caches/pypoetry']);
    expect(packageStorePaths('cargo', {}, home)).toEqual(['/Users/dev/.cargo']);
    expect(packageStorePaths('cargo', { CARGO_HOME: '/c' }, home)).toEqual(['/c']);
    expect(packageStorePaths('go', {}, home)).toEqual(['/Users/dev/go/pkg/mod', '/Users/dev/go/bin']);
    expect(packageStorePaths('go', { GOMODCACHE: '/m', GOBIN: '/b' }, home)).toEqual(['/m', '/b']);
  });
});

describe('githubLoginUse', () => {
  it.each([
    ['gh pr list', 'required'],
    ['curl https://x && gh api repos/o/r', 'required'],
    ['git ls-remote git@github.com:o/r.git', 'required'],
    ['git fetch ssh://git@github.com/o/r.git main', 'required'],
    ['git ls-remote https://github.com/o/r.git', 'optional'],
    ['git ls-remote https://GitHub.com/o/r.git', 'optional'],
    ['cd sub && git fetch https://github.com/o/r.git main', 'optional'],
    // An optional login goes only to git alone (by path is githubLoginAllowed's call).
    ['git ls-remote https://github.com/o/r.git && ./build.sh', 'none'],
    ['git fetch https://github.com/o/r.git && npm test', 'none'],
    // A required call gets the login it has on its other route.
    ['gh pr view 1 && npm test', 'required'],
    ['git ls-remote https://gitlab.com/o/r.git', 'none'],
    ['git ls-remote https://github.com.evil.test/o/r.git', 'none'],
    ['git log https://github.com/o/r', 'none'],
    ['curl https://api.github.com/x', 'none'],
    ['wget https://github.com/o/r/archive/main.zip', 'none'],
    ['npm i left-pad', 'none'],
    ['git status', 'none'],
  ] as const)('%s -> %s', (text, expected) => {
    expect(githubLoginUse(scanOf(text.split(' && ')))).toBe(expected);
  });
});

describe('the proxy route approval records for the run', () => {
  const key = { sessionId: 's', callId: 'c', tool: 'bash_execute', cwd: '', command: 'gh pr list' };

  it('carries whether the run gets the GitHub login, and is read once', () => {
    rememberSandboxPlan(key, 'guard');
    rememberProxyRoute(key, { github: true });
    expect(takeProxyRoute(key)).toEqual({ github: true });
    expect(takeProxyRoute(key)).toBeNull();
  });

  it('defaults to no login, and is dropped by a new plan for the same call', () => {
    rememberProxyRoute(key);
    rememberSandboxPlan(key, 'guard');
    expect(takeProxyRoute(key)).toBeNull();
    rememberProxyRoute(key);
    expect(takeProxyRoute(key)).toEqual({ github: false });
  });
});

describe('githubLoginAllowed', () => {
  it.each([
    ['gh pr list', true],
    ['cd x && gh pr list', true],
    ['git ls-remote git@github.com:o/r.git', true],
    ['./gh pr list', false],
    ['/abs/project/gh pr list', false],
    ['node_modules/.bin/gh pr list', false],
    ['./git ls-remote https://github.com/o/r.git', false],
    ['PATH=$PWD:$PATH gh pr list', false],
    ['gh() { echo x; }; gh pr list', false],
    ['function gh { echo x; }; gh pr list', false],
    ["alias gh='./x'; gh pr list", false],
    ['gh api user && printenv GH_TOKEN', false],
    ['gh api user && echo done', false],
    ['gh pr list --json number && jq .', false],
    ['gh api -f t=$GH_TOKEN user', false],
    ['gh api -f t=${GITHUB_TOKEN} user', false],
    ['gh api --hostname ghe.example.com user', false],
    ['gh api --hostname=ghe.example.com user', false],
    ['gh api --hostname github.com user', true],
    ['GH_HOST=ghe.example.com gh pr list', false],
    ["gh api user --jq 'env.GH_TOKEN'", false],
    ["gh api user -q '$ENV'", false],
    ["gh api user --jq '.login'", true],
    ['gh myext list', false],
    ['gh co 12', false],
    ['gh extension exec myext', false],
    ['gh config set editor vim', false],
    ['gh alias set --shell hi x', false],
    ['gh codespace ssh', false],
    ['gh secret list', false],
    ['gh repo clone o/r -- --template=/tmp/t', false],
    ['gh -R o/r pr view 1', true],
    ['gh release list', true],
    ['git fetch origin', true],
    ['git -C sub pull', true],
    ['git push -u origin main', true],
    ['git submodule update --init', true],
    ['git submodule foreach x', false],
    ['git rebase -x make main', false],
    ['git bisect run make', false],
    ['git difftool -x meld', false],
    ['git filter-branch --tree-filter x', false],
    ['git -c alias.x=y x', false],
    ['git -calias.x=y fetch', false],
    ['git --config-env=core.sshCommand=X fetch', false],
    ['git --exec-path=/tmp fetch', false],
    ['git fetch --upload-pack=/tmp/x', false],
    ['git push --receive-pack=/tmp/x', false],
    ['git push --exec=/tmp/x', false],
    ['git clone -u /tmp/x https://github.com/o/r.git', false],
    ['git clone -c core.sshCommand=x https://github.com/o/r.git', false],
    ['git clone --template=/tmp/t https://github.com/o/r.git', false],
    ['git status', false],
    ['git --attr-source fetch bisect run x', false],
    ['git --super-prefix fetch rebase main', false],
    ['git --unknown fetch', false],
    ['gh --unknown pr view', false],
    ['git -C sub fetch', true],
    ['git --no-pager fetch', true],
    ['git -C', false],
  ])('%s -> %s', (text, expected) => {
    expect(githubLoginAllowed(scanOf(text.split(' && ')), text)).toBe(expected);
  });
});

describe('namesGhAuth', () => {
  it.each([
    ['gh auth switch', true],
    ['gh -R o/r auth login', true],
    ['gh pr list && gh auth logout', true],
    ['gh pr list', false],
    ['echo gh auth', false],
  ])('%s -> %s', (text, expected) => {
    expect(namesGhAuth(scanOf(text.split(' && ')))).toBe(expected);
  });
});

describe('git remote names resolved to URLs', () => {
  const config = (pairs: [string, string][], branch: string | null = 'main') => parseGitRemoteConfig(pairs, branch);
  const base: [string, string][] = [
    ['remote.origin.url', 'https://github.com/o/r.git'],
    ['remote.fork.url', 'git@github.com:me/r.git'],
    ['remote.mirror.url', 'https://gitlab.com/o/r.git'],
    ['remote.corp.url', 'git@git.example.com:o/r.git'],
    ['remote.split.url', 'https://github.com/o/r.git'],
    ['remote.split.pushurl', 'git@github.com:o/r.git'],
    ['remote.splitcorp.url', 'https://github.com/o/r.git'],
    ['remote.splitcorp.pushurl', 'git@git.example.com:o/r.git'],
    ['remote.local.url', '/srv/git/r.git'],
    ['remote.plain.url', 'http://github.com/o/r.git'],
  ];
  const need = (command: string, pairs = base, branch: string | null = 'main') =>
    networkNeed(scanOf([command]), config(pairs, branch));

  it('proxies origin, and the login stays optional for https', () => {
    expect(need('git fetch origin')).toBe('proxyable');
    expect(need('git push origin main')).toBe('proxyable');
    expect(githubLoginUse(scanOf(['git fetch origin']), config(base))).toBe('optional');
  });

  it('proxies a second remote', () => {
    expect(need('git fetch mirror')).toBe('proxyable');
    expect(need('git pull --ff-only fork main')).toBe('proxyable');
    expect(githubLoginUse(scanOf(['git fetch fork']), config(base))).toBe('required');
  });

  it('uses pushurl for push and url for fetch, pull and ls-remote', () => {
    expect(need('git push split')).toBe('proxyable');
    expect(githubLoginUse(scanOf(['git push split']), config(base))).toBe('required');
    expect(githubLoginUse(scanOf(['git fetch split']), config(base))).toBe('optional');
    expect(need('git push splitcorp')).toBe('not-proxyable');
    expect(need('git fetch splitcorp')).toBe('proxyable');
    expect(need('git ls-remote splitcorp')).toBe('proxyable');
    expect(need('git pull splitcorp')).toBe('proxyable');
  });

  it('resolves an implied remote from the branch upstream, else origin', () => {
    const pairs: [string, string][] = [...base, ['branch.work.remote', 'mirror'], ['branch.work.pushremote', 'corp']];
    expect(need('git fetch', pairs, 'work')).toBe('proxyable');
    expect(need('git pull', pairs, 'work')).toBe('proxyable');
    expect(need('git push', pairs, 'work')).toBe('not-proxyable');
    expect(need('git push', pairs, 'main')).toBe('proxyable');
    expect(need('git fetch --prune')).toBe('proxyable');
    expect(need('git push -u')).toBe('proxyable');
    expect(need('git fetch', [['remote.corp.url', 'git@git.example.com:o/r.git']])).toBe('not-proxyable');
  });

  it("keeps an unknown name, a non-GitHub ssh remote and a non-https URL on today's route", () => {
    expect(need('git fetch nowhere')).toBe('not-proxyable');
    expect(need('git fetch corp')).toBe('not-proxyable');
    expect(need('git fetch local')).toBe('not-proxyable');
    expect(need('git fetch plain')).toBe('not-proxyable');
    expect(need('git fetch', [])).toBe('not-proxyable');
    expect(githubLoginUse(scanOf(['git fetch corp']), config(base))).toBe('none');
  });

  it('does not guess when the part could mean another repository or an unknown option value', () => {
    expect(need('git -C ../other fetch origin')).toBe('not-proxyable');
    expect(need('git fetch --upload-pack=x origin')).toBe('not-proxyable');
    expect(need('git push --push-option ci origin')).toBe('not-proxyable');
    expect(need('git fetch --all')).toBe('not-proxyable');
    expect(need('git fetch ../origin')).toBe('not-proxyable');
  });

  it('resolves only when nothing could move the folder or the remote', () => {
    const resolvable = (texts: string[], leadingCd = false) => gitRemoteNamesResolvable(scanOf(texts), leadingCd);
    expect(resolvable(['git fetch origin', 'git rebase origin/main'])).toBe(true);
    expect(resolvable(['cd ../other', 'git fetch origin'])).toBe(false);
    expect(resolvable(['cd ../other', 'git fetch origin'], true)).toBe(true);
    expect(resolvable(['cd a', 'git fetch origin', 'cd b', 'git push origin'], true)).toBe(false);
    expect(resolvable(['git fetch origin', 'cd b'], true)).toBe(false);
    expect(resolvable(['GIT_DIR=../x/.git git fetch origin'])).toBe(false);
    expect(resolvable(['git remote set-url origin https://github.com/a/b', 'git fetch origin'])).toBe(false);
    expect(resolvable(['git config remote.origin.url https://github.com/a/b', 'git fetch origin'])).toBe(false);
  });

  it('reads the folder of one literal leading cd', () => {
    expect(leadingCdPath('cd repo && git fetch origin')).toBe('repo');
    expect(leadingCdPath('cd ../a/b-c && git fetch origin && git pull')).toBe('../a/b-c');
    for (const command of [
      'cd - && git fetch origin',
      'cd $REPO && git fetch origin',
      'cd ~/x && git fetch origin',
      'cd ~bob/x && git fetch origin',
      'cd "a b" && git fetch origin',
      'cd -P x && git fetch origin',
      'cd x; git fetch origin',
      'cd x || git fetch origin',
      'cd x',
      'git fetch origin',
    ]) {
      expect(leadingCdPath(command), command).toBeNull();
    }
  });

  it("keeps a remote whose host is not allowed on today's route", () => {
    const allowed = urlOnAllowlist([{ host: 'github.com' }]);
    const pairs: [string, string][] = [
      ['remote.origin.url', 'https://github.com/o/r.git'],
      ['remote.gl.url', 'https://gitlab.com/o/r.git'],
      ['remote.ssh.url', 'git@github.com:o/r.git'],
    ];
    const withList = { ...parseGitRemoteConfig(pairs, 'main'), allowsUrl: allowed };
    expect(networkNeed(scanOf(['git fetch origin']), withList)).toBe('proxyable');
    expect(networkNeed(scanOf(['git fetch ssh']), withList)).toBe('proxyable');
    expect(networkNeed(scanOf(['git fetch gl']), withList)).toBe('not-proxyable');
  });

  it('classifies a call that names no remote name exactly as without a remote config', () => {
    const commands = [
      'curl https://example.com',
      'gh pr view 12',
      'git fetch https://github.com/o/r.git',
      'git fetch git@github.com:o/r.git',
      'git fetch git@gitlab.com:o/r.git',
      'git clone https://github.com/o/r.git',
      'git status',
      'git log --oneline',
      'npm install',
      'git submodule update --init',
    ];
    for (const command of commands) {
      expect(networkNeed(scanOf([command]), config(base)), command).toBe(networkNeed(scanOf([command])));
      expect(githubLoginUse(scanOf([command]), config(base)), command).toBe(githubLoginUse(scanOf([command])));
    }
  });

  it('does not defer a resolved GitHub https call, and defers a resolved ssh GitHub call without a login', () => {
    expect(proxyDeferral(scanOf(['git fetch origin']), ['/p'], { github: false }, {}, '/h', config(base))).toBeNull();
    expect(proxyDeferral(scanOf(['git fetch fork']), ['/p'], { github: false }, {}, '/h', config(base))).toBe(
      'gh-credentials'
    );
    expect(proxyDeferral(scanOf(['git fetch fork']), ['/p'], { github: true }, {}, '/h', config(base))).toBeNull();
  });
});
