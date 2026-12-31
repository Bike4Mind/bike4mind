import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { sandboxedHome } from '../../../../vitest.tempRoot';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  expectShellRun,
  forgetSessionWrites,
  gitRunsConfiguredProgram,
  recordSessionTreeWrite,
  recordSessionWrite,
  runsComputedCode,
  sessionScriptRun,
  shellCommandRan,
} from './sessionScripts';
import type { ToolContext } from './types';

// Whether the shell's git refuses to find a bare repository by itself depends on the host's git version.
const bareGit = vi.hoisted(() => ({ refuses: true }));
vi.mock('./shellWrites', async importOriginal => ({
  ...(await importOriginal<typeof import('./shellWrites')>()),
  gitRefusesImplicitBare: async () => bareGit.refuses,
}));

const WRITTEN = [
  'setup.sh',
  'sub/y.sh',
  'run.sh',
  'tools/go.py',
  'tools/x.ts',
  'tools/hook.js',
  'web/package.json',
  'Makefile',
  'vitest.config.ts',
  'src/a.test.ts',
  'tests/test_a.py',
  'py/tests/conftest.py',
  'rs/build.rs',
  'justfile',
  'Taskfile.yml',
  'cfg/custom.config.ts',
  'plugins/myplug.py',
  'a.R',
  'b.ps1',
  'npx',
  'npx.cmd',
  'pnpm',
  'sub/npx',
  'uv.bat',
];

describe('sessionScriptRun', () => {
  let root: string;
  const session = 'session-scripts-test';
  const context = { sessionId: session } as ToolContext;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-session-scripts-')));
    for (const directory of [
      'tools',
      'sub',
      'web',
      'src',
      'tests',
      'py/tests',
      'rs',
      'cfg',
      'plugins',
      'repo/.git/hooks',
      'repo/sub',
    ]) {
      await mkdir(join(root, directory), { recursive: true });
    }
    for (const file of [...WRITTEN, 'data.txt']) {
      await writeFile(join(root, file), 'x\n', 'utf8');
      if (file !== 'data.txt') await recordSessionWrite(context, join(root, file));
    }
  });

  afterAll(() => rm(root, { recursive: true, force: true }));

  const runs = async (command: string, sessionId = session) =>
    (await sessionScriptRun(command, root, sessionId))?.names ?? null;

  it.each([
    ['bash setup.sh', 'setup.sh'],
    ['./setup.sh', './setup.sh'],
    ['ROOT/setup.sh --flag', 'ROOT/setup.sh'],
    ['. ./setup.sh', './setup.sh'],
    ['sudo -E bash setup.sh', 'setup.sh'],
    ['sudo -u bob bash setup.sh', 'setup.sh'],
    ['timeout 5 python3 -u tools/go.py', 'tools/go.py'],
    ['env A=1 python3 tools/go.py', 'tools/go.py'],
    ['cd tools && python go.py', 'go.py'],
    ['bash < setup.sh', 'setup.sh'],
    ['Rscript a.R', 'a.R'],
    ['cat a.R | Rscript -', 'a.R'],
    ['cat setup.sh | sh', 'setup.sh'],
    ['bash -lc "bash setup.sh"', 'setup.sh'],
    ['echo ok; (bash setup.sh)', 'setup.sh'],
    ['make build', 'Makefile'],
    ['npx tsx tools/x.ts', 'tools/x.ts'],
    ['NPX tsx tools/x.ts', 'tools/x.ts'],
    ['npx.exe tsx tools/x.ts', 'tools/x.ts'],
    ['npx.cmd tsx tools/x.ts', 'tools/x.ts'],
    ['/usr/bin/npx tsx tools/x.ts', 'tools/x.ts'],
    ['./npx ls', './npx'],
    ['./npx.cmd ls', './npx.cmd'],
    ['./pnpm exec ls', './pnpm'],
    ['sub/npx ls', 'sub/npx'],
    ['ROOT/npx ls', 'ROOT/npx'],
    ['./uv.bat run ls', './uv.bat'],
    ['./npx tsx x.ts', './npx'],
    ['uv.bat run python tools/go.py', 'tools/go.py'],
    ['bash.bat setup.sh', 'setup.sh'],
    ['PNPM exec tsx tools/x.ts', 'tools/x.ts'],
    ['powershell.exe -File b.ps1', 'b.ps1'],
    ['bunx tsx tools/x.ts', 'tools/x.ts'],
    ['pnpm exec tsx tools/x.ts', 'tools/x.ts'],
    ['pnpm --filter app exec tsx tools/x.ts', 'tools/x.ts'],
    ['pnpm -F app exec tsx tools/x.ts', 'tools/x.ts'],
    ['npm exec -- tsx tools/x.ts', 'tools/x.ts'],
    ['npm x -- tsx tools/x.ts', 'tools/x.ts'],
    ['pnpx tsx tools/x.ts', 'tools/x.ts'],
    ['yarn exec tsx tools/x.ts', 'tools/x.ts'],
    ['bun x tsx tools/x.ts', 'tools/x.ts'],
    ['pnpm dlx tsx tools/x.ts', 'tools/x.ts'],
    ['yarn dlx tsx tools/x.ts', 'tools/x.ts'],
    ['uv run python tools/go.py', 'tools/go.py'],
    ['poetry run python tools/go.py', 'tools/go.py'],
    ['node --require=./tools/hook.js app.js', './tools/hook.js'],
    ['NODE_OPTIONS=--require=./tools/hook.js node app.js', './tools/hook.js'],
    ['NODE_OPTIONS="--require ./tools/hook.js" node app.js', './tools/hook.js'],
    ['npx vitest run', 'vitest.config.ts'],
    ['vitest', 'vitest.config.ts'],
    ['pytest', 'py/tests/conftest.py'],
    ['cd rs && cargo build', 'rs/build.rs'],
    ['just test', 'justfile'],
    ['task build', 'Taskfile.yml'],
    ['python3 tools/go.py -m pytest', 'tools/go.py'],
    ['uv run tools/go.py', 'tools/go.py'],
    ['vitest --config cfg/custom.config.ts', 'cfg/custom.config.ts'],
    ['npx jest -c cfg/custom.config.ts', 'cfg/custom.config.ts'],
    ['pnpm vitest --config=cfg/custom.config.ts', 'cfg/custom.config.ts'],
    ['pytest -p plugins.myplug', 'plugins/myplug.py'],
    ['git -c core.editor=./tools/hook.js commit', './tools/hook.js'],
    ['bash -c "cd sub && ./y.sh"', './y.sh'],
    ['bash -c "cd sub; bash y.sh"', 'y.sh'],
    ['bash -c "$(echo) ./run.sh"', './run.sh'],
    ['bash -c "$X ./run.sh"', './run.sh'],
    ['bash -c "`echo` ./run.sh"', './run.sh'],
    ["bash -c 'eval ./run.sh'", './run.sh'],
    ['bash +ec "cd sub; bash y.sh"', 'y.sh'],
    ['sudo -u bob bash -c "cd sub && ./y.sh"', './y.sh'],
    ['timeout -s KILL 5 bash -c "cd sub && ./y.sh"', './y.sh'],
    ['echo "$(./run.sh)"', './run.sh'],
    ['echo "$(bash run.sh)"', 'run.sh'],
    ['bash <(cat run.sh)', 'run.sh'],
    ['cat run.sh | sudo bash', 'run.sh'],
    ['cat run.sh | env bash', 'run.sh'],
    ['time FOO=1 make', 'Makefile'],
    ['cat run.sh | time FOO=1 bash', 'run.sh'],
    ['./run.sh; constructor', './run.sh'],
    ['__proto__; ./run.sh', './run.sh'],
    ['bash.exe setup.sh', 'setup.sh'],
    ['BASH.EXE -c "bash setup.sh"', 'setup.sh'],
    ['cat setup.sh | sh.exe', 'setup.sh'],
    ['nice --adj 5 make', 'Makefile'],
    ['cat run.sh | nice --adj 5 bash', 'run.sh'],
    ["env -S './run.sh'", './run.sh'],
    ["env -S 'bash run.sh'", 'run.sh'],
    ['env -S make', 'Makefile'],
    ['env -iS make build', 'Makefile'],
    ['env --split-string=./run.sh', './run.sh'],
    ['env -S \'bash -c "cd sub && ./y.sh"\'', './y.sh'],
    ['cat run.sh | env -S bash', 'run.sh'],
    ["git -c alias.z='!sh run.sh' z", 'run.sh'],
    ['/usr/bin/git -c core.hooksPath=./run.sh commit', './run.sh'],
  ])('finds %s', async (command, name) => {
    expect(await runs(command.replace('ROOT', root))).toContain(name.replace('ROOT', root));
  });

  it('finds a launcher path spelled relative to the directory a cd moved into', async () => {
    const id = 'launcher-after-cd';
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'sub/npx'));
    expect(await runs('cd sub && ./npx ls', id)).toContain('./npx');
    expect(await runs('./npx ls', id)).toBeNull();
  });

  it('finds a path-spelled launcher behind another launcher', async () => {
    expect(await runs('npx ./npx ls')).toContain('./npx');
  });

  it('matches a written file in the home folder given as ~', async () => {
    const script = join(sandboxedHome(), 'b4m-session-scripts-nonexistent.sh');
    await recordSessionWrite(context, script);
    expect(await runs('bash ~/b4m-session-scripts-nonexistent.sh')).toHaveLength(1);
    expect(await runs('cd ~ && bash b4m-session-scripts-nonexistent.sh')).toEqual([
      'b4m-session-scripts-nonexistent.sh',
    ]);
  });

  it.each(['cd web && npm run build', 'pnpm --dir web test', 'yarn --cwd web build'])(
    'finds the package.json %s reads',
    async command => {
      expect(await runs(command)).toEqual(['web/package.json']);
    }
  );

  it.each([
    'cat setup.sh',
    'git add setup.sh tools/go.py',
    'git status',
    'chmod +x setup.sh',
    'npm test',
    'cd tools && npm test',
    'python3 -c "print(1)"',
    'bash data.txt',
    'grep x setup.sh | wc -l',
    'bash $SCRIPT',
    'cd src && npx vitest run a.test.ts',
    'cd tests && python -m pytest test_a.py',
    'npx prettier --write tools/x.ts',
    'npx eslint tools/x.ts',
    'npx tsc -p tools/x.ts',
    'pnpm exec eslint tools/x.ts',
    'echo "$(cat run.sh)"',
    'diff <(cat run.sh) data.txt',
    'cat run.sh | sudo tee out.txt',
    'command -v ./run.sh',
  ])('ignores %s', async command => {
    expect(await runs(command)).toBeNull();
  });

  it('does not take a file the same call writes for one its -c string runs', async () => {
    const output = join(root, 'out.txt');
    await writeFile(output, 'x\n', 'utf8');
    await recordSessionWrite(context, output);
    const command = "true; bash -c 'echo x > out.txt'";
    expect((await sessionScriptRun(command, root, session, [output]))?.names ?? null).toBeNull();
    expect((await sessionScriptRun("bash -c 'echo x > out.txt; ./run.sh'", root, session, [output]))?.names).toEqual([
      './run.sh',
    ]);
  });

  it.each([
    "true; bash -c 'echo y > run.sh; eval ./run.sh'",
    "true; bash -c 'echo y > run.sh; eval bash run.sh'",
    "true; bash -c 'echo y > run.sh; builtin eval ./run.sh'",
    `true; sh -c "echo y > run.sh; eval ./run.sh"`,
  ])('finds a file the same call writes and its -c string evals: %s', async command => {
    const names = (await sessionScriptRun(command, root, session, [join(root, 'run.sh')]))?.names ?? [];
    expect(names.some(name => name.endsWith('run.sh'))).toBe(true);
  });

  it('only counts files the same session wrote', async () => {
    expect(await runs('bash setup.sh', 'another-session')).toBeNull();
  });

  it.each([
    ['bash setup.sh', 'shell'],
    ['. ./setup.sh', 'shell'],
    ['./setup.sh', 'direct'],
    ['timeout 5 ./setup.sh', 'direct'],
    ['cd . && echo go && bash setup.sh', 'shell'],
    ['set -e; bash setup.sh', 'shell'],
    ['set -eux; bash setup.sh', 'shell'],
    ['set +x; ./setup.sh', 'direct'],
    ['set -euo pipefail; bash setup.sh', 'shell'],
    ['set -o errexit -o nounset +o xtrace; bash setup.sh', 'shell'],
    ['set -e -u -x; ./setup.sh', 'direct'],
    ['[ -f setup.sh ] && bash setup.sh', 'shell'],
    ['if [ -d . ]; then bash setup.sh; fi', 'shell'],
    ['{ echo "${HOME:-x}"; } && bash setup.sh', 'shell'],
    ["printf '%s\\n' x | cat; bash setup.sh", 'shell'],
    ['git status && git log -1 && bash setup.sh', 'shell'],
    ['cd . && bash setup.sh', 'shell'],
  ])('lists the file %s runs, for its contents, as run by %s', async (command, runs) => {
    const bodies = (await sessionScriptRun(command, root, session))?.bodies;
    expect(bodies).toEqual({
      files: [expect.objectContaining({ path: expect.stringMatching(/[\\/]setup\.sh$/), runs, directories: [root] })],
      unlisted: false,
    });
  });

  it.each([
    'python3 setup.sh',
    'zsh setup.sh',
    'cat setup.sh | sh',
    'bash < setup.sh',
    // The shell the file runs in is not a fresh one, or reads code other than the file.
    'bash -s setup.sh',
    'bash -x setup.sh',
    'BASH_ENV=f bash setup.sh',
    'export BASH_ENV=f; bash setup.sh',
    'PATH=./bin:$PATH bash setup.sh',
    'env BASH_ENV=f ./setup.sh',
    'alias ls=x; source ./setup.sh',
    'shopt -s expand_aliases; . ./setup.sh',
    'f() { :; }; bash setup.sh',
    'source setup.sh',
    '. setup.sh',
    // Anything that may change what a later program inherits or runs.
    'source ./data.txt; bash setup.sh',
    'source /dev/stdin <<< x; bash setup.sh',
    'command export PATH=x; bash setup.sh',
    '\\export PATH=x; bash setup.sh',
    'builtin hash -p x ls; ./setup.sh',
    'builtin shopt -s expand_aliases; source ./setup.sh',
    'read HOME <<< h; bash setup.sh',
    'for HOME in h; do ./setup.sh; done',
    'select PATH in a; do bash setup.sh; done',
    'printf -v PATH x; bash setup.sh',
    '$(echo export) PATH=x; bash setup.sh',
    // `set` forms a later shell or sourced script may feel.
    'set; bash setup.sh',
    'set -a; bash setup.sh',
    'set -o allexport; bash setup.sh',
    'set -o posix; bash setup.sh',
    'set -f; bash setup.sh',
    'set -o noglob; bash setup.sh',
    'set -- a b; bash setup.sh',
    'set - ; bash setup.sh',
    'set a b; bash setup.sh',
    'set -e foo; bash setup.sh',
    'set -oe pipefail; bash setup.sh',
    'set -o; bash setup.sh',
    // Shapes whose effect the scan does not model: arithmetic, subscripts, keywords, names it cannot read as typed.
    '(( HOME = 1 )); bash ./setup.sh',
    ': $(( HOME = 1 )); bash setup.sh',
    'echo $((HOME=1)); bash setup.sh',
    'true $[HOME=1]; bash setup.sh',
    ': ${a[HOME=1]}; bash setup.sh',
    '[[ 1 -eq HOME=1 ]]; bash setup.sh',
    'if (( HOME = 1 )); then bash setup.sh; fi',
    'wait $((HOME=1)); bash setup.sh',
    'wait -p HOME; bash setup.sh',
    'test -v "a[HOME=1]"; bash setup.sh',
    '[ -v "a[HOME=1]" ]; bash setup.sh',
    '[ -n "$op" ] && bash setup.sh',
    ': ${HOME:=h}; bash setup.sh',
    ': ${!x}; bash setup.sh',
    ': ${x@P}; bash setup.sh',
    '! true; bash setup.sh',
    'time read HOME <<< h; bash setup.sh',
    're\\ad HOME <<< h; bash setup.sh',
    "le''t HOME=1; bash setup.sh",
    "so''urce ./a.sh; bash setup.sh",
    'co""mmand export PATH=x; bash setup.sh',
    "printf $'-v' PATH x; bash setup.sh",
    "printf '-v' PATH x; bash setup.sh",
    'printf "$f" PATH; bash setup.sh',
    'echo hi {HOME}>f; bash setup.sh',
    'echo hi {HOME}>&-; bash setup.sh',
    'cat <<EOF\n$((HOME=1))\nEOF\nbash setup.sh',
    'cat <<EOF\n${a[HOME=1]}\nEOF\nbash setup.sh',
    'echo ${x:-$((HOME=1))}; bash setup.sh',
    // git that may rewrite work-tree files, which the scan does not report as writes.
    'git checkout HEAD -- setup.sh; bash setup.sh',
    'git stash pop && bash setup.sh',
    'git -C . reset --hard && ./setup.sh',
    'git co main; bash setup.sh',
    'git --attr-source status checkout HEAD -- setup.sh; bash setup.sh',
    'sh -c "git restore setup.sh"; bash setup.sh',
    // A folder the scan cannot be sure the file runs in.
    'cd .; bash setup.sh',
    '(cd .) && bash setup.sh',
    'cd - && bash setup.sh',
    'builtin cd . && bash setup.sh',
    'pushd . && bash setup.sh',
  ])('lists no readable contents for %s', async command => {
    const bodies = (await sessionScriptRun(command, root, session))?.bodies;
    expect(bodies?.unlisted).toBe(true);
  });

  it.each([
    ['bash setup.sh', ['setup.sh']],
    ['./setup.sh', ['setup.sh']],
    ['bash setup.sh', ['.']],
  ])('lists no readable contents for %s when the call itself writes %j', async (command, writes) => {
    const bodies = (
      await sessionScriptRun(
        command,
        root,
        session,
        writes.map(path => join(root, path))
      )
    )?.bodies;
    expect(bodies?.unlisted).toBe(true);
  });

  it('lists no readable contents for a hook the call itself writes before git runs it', async () => {
    const id = 'session-scripts-hook-rewritten';
    const repo = join(root, 'repo');
    await recordSessionWrite({ sessionId: id } as ToolContext, join(repo, '.git/hooks/pre-commit'));

    expect((await sessionScriptRun('git commit -m x', repo, id))?.bodies.unlisted).toBe(false);
    const run = await sessionScriptRun('git commit -m x', repo, id, [join(repo, '.git/hooks/pre-commit')]);
    expect(run?.bodies.unlisted).toBe(true);
  });

  it.each([
    ['git commit -m x; ./.git/hooks/pre-commit', ['./.git/hooks/pre-commit']],
    ['git --git-dir=.git commit -m x', ['.git']],
  ])('keeps a hook the call also reaches another way among the files %s runs', async (command, names) => {
    const id = 'session-scripts-hook-also-run';
    const repo = join(root, 'repo');
    await recordSessionWrite({ sessionId: id } as ToolContext, join(repo, '.git/hooks/pre-commit'));

    const run = await sessionScriptRun(command, repo, id);
    expect(run?.names).toEqual(names);
    expect(run?.generation).not.toBe('');
  });

  it.each([
    ['read HOME <<< h; git status', true],
    ['git status', false],
    ['export PATH=x; git status', false],
    ['[ -f x ] && git status', false],
    ["printf '%s' x; git status", false],
    ['(( HOME = 1 )); git status', true],
    ["e''xport HOME=h; git status", true],
    ['declare -i x=HOME=1; git status', true],
    ['declare -n x=HOME; git status', true],
    ['export "$v"; git status', true],
    ['export -n HOME; git status', true],
    // `{NAME}>file` reads as a word and a redirect; `$((...))` in a here-document or `${x:-...}` as `$( (...) )`.
    ['echo hi {HOME}>f; git status', true],
    ['echo ${x}>f; git status', false],
    ['cat <<EOF\n$((HOME=1))\nEOF\ngit status', true],
    ['cat <<EOF\n${a[HOME=1]}\nEOF\ngit status', true],
    ["cat <<'EOF'\n$((HOME=1))\nEOF\ngit status", false],
    ['echo ${x:-$((HOME=1))}; git status', true],
    ['echo "${x:-$((HOME=1))}"; git status', true],
    ['echo "$( (HOME=1) )"; git status', false],
  ])('says whether %s changes what the programs it starts inherit', async (command, changed) => {
    const id = 'session-scripts-state';
    const repo = join(root, 'repo');
    await recordSessionWrite({ sessionId: id } as ToolContext, join(repo, '.git/config'));
    const run = await sessionScriptRun(command, repo, id);
    expect(run?.stateChanged).toBe(changed);
    if (changed) expect(run?.bodies.unlisted).toBe(true);
  });

  it('changes the generation when the script is written again', async () => {
    const before = await sessionScriptRun('bash setup.sh', root, session);
    await recordSessionWrite(context, join(root, 'setup.sh'));
    const after = await sessionScriptRun('bash setup.sh', root, session);
    expect(after?.generation).not.toBe(before?.generation);
  });

  it('flags git in a repository whose hooks were written, past an approved run', async () => {
    const id = 'session-scripts-hooks';
    const repo = join(root, 'repo');
    await recordSessionWrite({ sessionId: id } as ToolContext, join(repo, '.git/hooks/pre-commit'));

    const run = await sessionScriptRun('git commit -m x', repo, id);
    expect(run?.hooks.map(([repository]) => repository)).toEqual([repo]);
    // The hook is listed for its contents only: git runs it as a program from the repository.
    expect(run?.names).toEqual([]);
    expect(run?.bodies.files.map(({ path, runs, directories }) => [basename(path), runs, directories])).toEqual([
      ['pre-commit', 'direct', [repo]],
    ]);
    expect(await sessionScriptRun('git status', root, id)).toBeNull();
    expect(await sessionScriptRun(`git -C ${repo} status`, root, id)).not.toBeNull();
    expect(await sessionScriptRun('timeout -s KILL 5 git status', repo, id)).not.toBeNull();

    expectShellRun('key', id, run!.hooks);
    shellCommandRan({ sessionId: id, approvedKey: 'key' } as ToolContext);
    // The run clears the wider floor; the hook itself is still this session's.
    expect((await sessionScriptRun('git status', repo, id))?.hookWrites).toEqual([repo]);
  });

  it('flags git in the enclosing repository after a config write from a subfolder', async () => {
    const id = 'session-scripts-subfolder';
    const repo = join(root, 'repo');
    await recordSessionWrite({ sessionId: id } as ToolContext, join(repo, 'sub', '.git', 'config'));
    expect((await sessionScriptRun('git status', repo, id))?.hooks).toEqual([[repo, expect.any(Number)]]);
  });

  it('flags git everywhere after a write to the global git config', async () => {
    const id = 'session-scripts-global';
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'home', '.gitconfig'));
    expect((await sessionScriptRun('git status', join(root, 'tools'), id))?.hooks).toHaveLength(1);
  });

  it.each([
    'git --git-dir ./evil --work-tree=. status',
    'git --git-dir=evil status',
    'GIT_DIR=./evil GIT_WORK_TREE=. git status',
    'export GIT_DIR=evil; git status',
    'env GIT_COMMON_DIR=evil git log',
    'cd sub && GIT_DIR=../evil git status',
    'XDG_CONFIG_HOME=./xdg git status',
    'export XDG_CONFIG_HOME=xdg && git log',
    'EDITOR=./x.sh git commit --allow-empty',
    'VISUAL=./x.sh git commit --allow-empty',
    "EDITOR='./x.sh --wait' git rebase -i HEAD~1",
    'PAGER=./x.sh git log',
    'SSH_ASKPASS=./x.sh git fetch',
    'PATH=./bin:$PATH git help clean',
    'PATH=bin:"$PATH" git --help clean',
    'export PATH="$PWD/bin:$PATH"; git log',
    'PATH=$PATH:./bin git help clean',
    'GIT_DIR=""./evil git status',
    'GIT_DIR="$PWD"/evil git status',
    'GIT_DIR=${PWD}/evil git status',
    'GIT_DIR=$(pwd)/evil git status',
    'GIT_DIR=`pwd`/evil git status',
    'GIT_DIR=e\\vil git status',
    'd=evil; GIT_DIR=$d git status',
    'GIT_DIR=$X git status',
    'git --git-dir=""./evil status',
    "git --git-dir './evil' status",
    'XDG_CONFIG_HOME=""./xdg git status',
    'XDG_CONFIG_HOME=$X git status',
    'PATH=:$PATH git help clean',
    'PATH=$PATH: git help clean',
    'PATH=$(pwd)/bin:$PATH git help clean',
    'PATH="$PWD"/bin:$PATH git help clean',
    'export GIT_DIR=./evil; find . -maxdepth 0 -exec git status \\;',
    'export GIT_DIR=./evil; find . -maxdepth 0 -execdir env git status \\;',
    'env -C sub GIT_DIR=../evil git status',
    'set -a; read -r GIT_DIR <<< ./evil; git status',
    'set -a; read -r GIT_COMMON_DIR <<< ./evil; git status',
    'set -a; read -r XDG_CONFIG_HOME <<< ./xdg; git status',
    'set -a; read -r PATH <<< ./bin; git help clean',
    'export PATH="$(pnpm bin):$PATH"; git status',
  ])('flags %s, where git reads config or runs a program from a file this session wrote', async command => {
    const id = 'session-scripts-git-reads';
    for (const file of ['evil/config', 'xdg/git/config', 'x.sh', 'bin/man']) {
      await recordSessionWrite({ sessionId: id } as ToolContext, join(root, file));
    }
    expect(await runs(command, id)).not.toBeNull();
  });

  it.each([
    'git status',
    'git --git-dir=other status',
    'GIT_DIR=other git status',
    'XDG_CONFIG_HOME=other git status',
    'EDITOR=vim git commit',
    'PAGER=cat git log',
    'PATH=/usr/bin:$PATH git log',
    'PATH=other:$PATH git help clean',
    'PATH=other:${PATH} git help clean',
    'echo PATH=./bin; git status',
    "git commit -m 'EDITOR=./x.sh'",
  ])('ignores %s, where git reads nothing this session wrote', async command => {
    const id = 'session-scripts-git-reads';
    for (const file of ['evil/config', 'xdg/git/config', 'x.sh', 'bin/man']) {
      await recordSessionWrite({ sessionId: id } as ToolContext, join(root, file));
    }
    expect(await runs(command, id)).toBeNull();
  });

  it('counts a file the script itself makes executable as a program in a PATH folder', async () => {
    const id = 'session-scripts-chmod-program';
    await writeFile(join(root, 'tools', 'later'), '#!/bin/sh\n', 'utf8');
    await chmod(join(root, 'tools', 'later'), 0o644);
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'tools', 'later'));
    const path = 'export PATH="$(cd tools && pwd):$PATH" && git commit --allow-empty';
    expect(await runs(path, id)).toBeNull();
    expect(await runs(`chmod +x tools/later && ${path}`, id)).not.toBeNull();
    expect(await runs(`chmod a+x tools/later && ${path}`, id)).not.toBeNull();
    expect(await runs(`chmod 755 tools/later && ${path}`, id)).not.toBeNull();
    expect(await runs(`chmod -R u+x tools/later && ${path}`, id)).not.toBeNull();
    expect(await runs(`chmod 644 tools/later && ${path}`, id)).toBeNull();
    expect(await runs(`chmod -x tools/later && ${path}`, id)).toBeNull();
    expect(await runs(`chmod +x tools/other && ${path}`, id)).toBeNull();
  });

  it('reads a PATH entry bash fills in as a folder of programs only once the session wrote a program', async () => {
    const id = 'session-scripts-path-programs';
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'src', 'a.ts'));
    expect(await runs('export PATH="$(pnpm bin):$PATH"; git status', id)).toBeNull();
    expect(await runs('set -a; read -r PATH <<< ./x; git status', id)).toBeNull();
    await writeFile(join(root, 'tools', 'plain'), 'x\n', 'utf8');
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'tools', 'plain'));
    expect(await runs('export PATH="$(pnpm bin):$PATH"; git status', id)).toBeNull();
    await writeFile(join(root, 'tools', 'vim'), '#!/bin/sh\n', 'utf8');
    await chmod(join(root, 'tools', 'vim'), 0o755);
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'tools', 'vim'));
    expect(await runs('export PATH="$(pnpm bin):$PATH"; git status', id)).not.toBeNull();
    expect(await runs('export PATH="$(cd tools && pwd):$PATH"; git commit --allow-empty', id)).not.toBeNull();
    const binId = 'session-scripts-path-bin';
    await recordSessionWrite({ sessionId: binId } as ToolContext, join(root, 'node_modules', '.bin', 'x'));
    expect(await runs('export PATH="$(pnpm bin):$PATH"; git status', binId)).not.toBeNull();
    const treeId = 'session-scripts-path-tree';
    await recordSessionTreeWrite({ sessionId: treeId } as ToolContext, join(root, 'vendor'));
    expect(await runs('export PATH="$(pnpm bin):$PATH"; git status', treeId)).not.toBeNull();
  });

  it('reads a git dir from each folder git is moved into', async () => {
    const id = 'session-scripts-git-dir-moved';
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'sub', 'evil', 'config'));
    expect(await runs('GIT_DIR=evil git -C sub status', id)).not.toBeNull();
    expect(await runs('GIT_DIR=evil git status', id)).toBeNull();
  });

  it('reads a variable name in any case on Windows only', async () => {
    const id = 'session-scripts-git-reads';
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'evil/config'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      expect(await runs('git_dir=./evil git status', id)).toBeNull();
      Object.defineProperty(process, 'platform', { value: 'win32' });
      expect(await runs('git_dir=./evil git status', id)).not.toBeNull();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('does not flag git run in a bare layout the session wrote, which the shell refuses to find by itself', async () => {
    const id = 'session-scripts-bare';
    const folder = join(root, 'bare');
    await mkdir(join(folder, 'objects'), { recursive: true });
    await mkdir(join(folder, 'refs'), { recursive: true });
    await writeFile(join(folder, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    await writeFile(join(folder, 'config'), '[diff]\n\texternal = touch MARK\n', 'utf8');
    await recordSessionWrite({ sessionId: id } as ToolContext, join(folder, 'config'));
    await recordSessionWrite({ sessionId: id } as ToolContext, join(folder, 'commondir'));
    expect(await sessionScriptRun('git -C bare diff HEAD~1 HEAD', root, id)).toBeNull();
    expect(await sessionScriptRun('cd bare && git diff HEAD~1 HEAD', root, id)).toBeNull();
  });

  it('flags git run in a bare layout the session wrote where the shell finds it by itself', async () => {
    const id = 'session-scripts-bare-found';
    const folder = join(root, 'bare-found');
    await mkdir(join(folder, 'objects'), { recursive: true });
    await mkdir(join(folder, 'refs'), { recursive: true });
    await writeFile(join(folder, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    await writeFile(join(folder, 'config'), '[diff]\n\texternal = touch MARK\n', 'utf8');
    await recordSessionWrite({ sessionId: id } as ToolContext, join(folder, 'config'));
    bareGit.refuses = false;
    try {
      expect(await sessionScriptRun('git -C bare-found diff HEAD~1 HEAD', root, id)).not.toBeNull();
      expect(await sessionScriptRun('cd bare-found && git diff HEAD~1 HEAD', root, id)).not.toBeNull();
    } finally {
      bareGit.refuses = true;
    }
  });

  it('runs a launched file from the folder env -C names', async () => {
    const id = 'session-scripts-env-c';
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'sub', 'y.sh'));
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'sub', 'npx'));
    expect(await runs('env -C sub ./y.sh', id)).toEqual(['./y.sh']);
    expect(await runs('env -C sub bash y.sh', id)).toEqual(['y.sh']);
    // bash opens a redirect from its own folder, not the one env moves the command to.
    expect(await runs('env -C sub bash < y.sh', id)).toBeNull();
    expect(await runs('bash < sub/y.sh', id)).toEqual(['sub/y.sh']);
    expect(await runs('env -C sub ./npx ls', id)).toEqual(['./npx']);
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'sub', 'jest'));
    expect(await runs('env -C sub ./npx vitest', id)).toEqual(['./npx']);
    expect(await runs('env -C sub ./jest', id)).toEqual(['./jest']);
    expect(await runs('env -C other ./npx vitest', id)).toBeNull();
    expect(await runs('env -C other ./jest', id)).toBeNull();
    expect(await runs('env -C other ./y.sh', id)).toBeNull();
    expect(await runs('cd sub && ./y.sh', id)).toEqual(['./y.sh']);
  });

  it('flags git after a write under .husky', async () => {
    const id = 'session-scripts-husky';
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'repo', '.husky', 'pre-push'));
    expect((await sessionScriptRun('git push', join(root, 'repo'), id))?.hooks).toHaveLength(1);
  });

  describe('in a repository with core.hooksPath set', () => {
    let repo: string;
    const hookFile = (): string => join(repo, 'tools', 'githooks', 'pre-push');
    beforeAll(async () => {
      repo = join(root, 'hooks-path-repo');
      await mkdir(join(repo, 'tools', 'githooks'), { recursive: true });
      execFileSync('git', ['init', '-q', repo]);
      execFileSync('git', ['-C', repo, 'config', 'core.hooksPath', 'tools/githooks']);
    });

    it('flags git after a write in the configured hooks folder, from a subfolder too', async () => {
      const id = 'session-scripts-hooks-path';
      await recordSessionWrite({ sessionId: id } as ToolContext, hookFile());
      expect((await sessionScriptRun('git push', repo, id))?.hooks).toEqual([[repo, expect.any(Number)]]);
      await mkdir(join(repo, 'tools', 'sub'), { recursive: true });
      expect((await sessionScriptRun('git push', join(repo, 'tools', 'sub'), id))?.hooks).toHaveLength(1);
      expect((await sessionScriptRun(`git -C ${repo} fetch`, root, id))?.hooks).toHaveLength(1);
    });

    it('does not flag git after a write elsewhere in the repository', async () => {
      const id = 'session-scripts-hooks-path-other';
      await recordSessionWrite({ sessionId: id } as ToolContext, join(repo, 'tools', 'build.sh'));
      expect(await sessionScriptRun('git push', repo, id)).toBeNull();
    });

    it('keeps flagging the hook after a run, with a new generation once it is rewritten', async () => {
      const id = 'session-scripts-hooks-path-seen';
      await recordSessionWrite({ sessionId: id } as ToolContext, hookFile());
      const first = await sessionScriptRun('git push', repo, id);
      expectShellRun('hooks-path-key', id, first!.hooks);
      shellCommandRan({ sessionId: id, approvedKey: 'hooks-path-key' } as ToolContext);
      expect((await sessionScriptRun('git push', repo, id))?.hookWrites).toEqual([repo]);
      await recordSessionWrite({ sessionId: id } as ToolContext, hookFile());
      const again = await sessionScriptRun('git push', repo, id);
      expect(again?.hookWrites).toEqual([repo]);
      expect(again?.generation).not.toBe(first?.generation);
    });

    it.each([
      'gh pr checkout 1',
      'gh pr create --fill',
      'gh pr merge 1 --squash',
      'gh pr -R o/r checkout 1',
      'gh repo sync',
      'gh repo clone o/r',
      'gh repo fork --clone',
      'gh repo fork o/r --clone=true',
      'gh gist clone 1',
      'gh pr close 1 -d',
      'gh pr close 1 --delete-branch',
      'gh issue develop 1 --checkout',
      'gh repo create o/r --source .',
      'gh repo create o/r --clone',
    ])('flags %s, which runs git locally', async command => {
      const id = 'session-scripts-hooks-path-gh';
      await recordSessionWrite({ sessionId: id } as ToolContext, hookFile());
      expect((await sessionScriptRun(command, repo, id))?.hooks).toHaveLength(1);
    });

    it.each([
      'gh pr view 1',
      'gh api repos/o/r',
      'gh repo fork o/r',
      'gh issue create',
      'gh repo view',
      'gh pr close 1',
      'gh issue develop 1',
      'gh repo create o/r --public',
    ])('does not flag %s', async command => {
      const id = 'session-scripts-hooks-path-gh';
      await recordSessionWrite({ sessionId: id } as ToolContext, hookFile());
      expect(await sessionScriptRun(command, repo, id)).toBeNull();
    });
  });

  it('asks before any script run once more files were written than it keeps', async () => {
    const id = 'session-scripts-overflow';
    for (let index = 0; index <= 200; index++) {
      await recordSessionWrite({ sessionId: id } as ToolContext, join(root, `gen-${index}.txt`));
    }
    const run = await sessionScriptRun('bash data.txt', root, id);
    expect(run).toMatchObject({ names: ['data.txt'], untracked: true });
    expect(await sessionScriptRun('git status', root, id)).toBeNull();
  });

  describe('reading the record as the full list of what the session wrote', () => {
    const flood = async (id: string, count = 201): Promise<void> => {
      for (let index = 0; index < count; index++) {
        await recordSessionWrite({ sessionId: id } as ToolContext, join(root, `flood-${index}.txt`));
      }
    };

    it.each([
      'for f in m*.sh; do bash "$f"; done',
      'for f in ./m?de.sh; do . "$f"; done',
      'for f in m*.js; do node "$f"; done',
      'for f in m*; do ./"$f"; done',
    ])('cannot place what %s runs once writes were forgotten', async command => {
      const id = `session-scripts-loop-${command}`;
      await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'made.sh'));
      await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'made.js'));
      await flood(id);
      const run = await sessionScriptRun(command, root, id);
      expect(run).toMatchObject({ untracked: true, bodies: { unlisted: true } });
    });

    it('leaves a loop over literal names alone once writes were forgotten', async () => {
      const id = 'session-scripts-loop-literal';
      await flood(id);
      expect(await sessionScriptRun('for f in absent.sh; do bash "$f"; done', root, id)).toBeNull();
    });

    it('finds a written script behind more matches than a loop used to follow', async () => {
      const id = 'session-scripts-loop-many';
      for (let index = 0; index < 40; index++) {
        await recordSessionWrite({ sessionId: id } as ToolContext, join(root, `many-${index}.sh`));
      }
      await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'many-last.sh'));
      const names = await runs('for f in many-*.sh; do bash "$f"; done', id);
      expect(names?.some(name => name.endsWith('many-last.sh'))).toBe(true);
    });

    it('cannot place a loop with more values than it follows', async () => {
      const id = 'session-scripts-loop-cut';
      await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'made.sh'));
      const digits = '0 1 2 3 4 5 6 7 8 9';
      const command = `for a in ${digits}; do for b in ${digits}; do for c in ${digits}; do for d in ${digits}; do bash "$a$b$c$d"; done; done; done; done`;
      expect(await sessionScriptRun(command, root, id)).toMatchObject({ bodies: { unlisted: true } });
    });

    it('reads a pattern as code only when what the reader prints reaches an interpreter', async () => {
      const id = 'session-scripts-timeout-reader';
      await writeFile(join(root, 'piped-1.sh'), 'echo hi\n');
      await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'piped-1.sh'));
      await flood(id);
      for (const command of ['timeout 5 cat piped-*.sh | bash', 'cat piped-*.sh | bash']) {
        expect(await sessionScriptRun(command, root, id), command).toMatchObject({ bodies: { unlisted: true } });
      }
      expect(await sessionScriptRun('timeout 5 cat piped-*.sh | grep x', root, id)).toBeNull();
    });

    it('cannot place the conftest.py files pytest loads once writes were forgotten', async () => {
      const id = 'session-scripts-conftest';
      const empty = join(root, 'tests-only');
      await mkdir(empty, { recursive: true });
      await recordSessionWrite({ sessionId: id } as ToolContext, join(empty, 'sub', 'conftest.py'));
      await flood(id);
      expect(await sessionScriptRun('pytest', empty, id)).toMatchObject({ bodies: { unlisted: true } });
    });

    describe('for git config files outside the repository', () => {
      const PAGER = '[core]\n\tpager = ./made.sh\n';
      let repo: string;
      let outside: string;
      const global = (): string => join(outside, '.gitconfig');

      beforeEach(async () => {
        repo = await realpath(await mkdtemp(join(tmpdir(), 'b4m-config-repo-')));
        outside = await realpath(await mkdtemp(join(tmpdir(), 'b4m-config-outside-')));
        execFileSync('git', ['init', '-q', repo]);
        vi.stubEnv('HOME', outside);
        vi.stubEnv('XDG_CONFIG_HOME', join(outside, 'none'));
      });

      afterEach(async () => {
        vi.unstubAllEnvs();
        await rm(repo, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
      });

      const configWrites = async (id: string): Promise<string[]> =>
        (await sessionScriptRun('git status', repo, id))?.configWrites ?? [];

      it('leaves the global config alone when this session did not write it', async () => {
        await writeFile(global(), PAGER);
        await flood('session-scripts-config-global');
        expect(await configWrites('session-scripts-config-global')).toEqual([]);
      });

      it('counts a file the global config includes, which it may have written', async () => {
        await writeFile(global(), '[include]\n\tpath = extra.inc\n');
        await writeFile(join(outside, 'extra.inc'), PAGER);
        await flood('session-scripts-config-include');
        expect(await configWrites('session-scripts-config-include')).toEqual([repo]);
      });

      it('still counts the global config it wrote', async () => {
        await writeFile(global(), PAGER);
        await recordSessionWrite({ sessionId: 'session-scripts-config-kept' } as ToolContext, global());
        await flood('session-scripts-config-kept');
        expect(await configWrites('session-scripts-config-kept')).toEqual([repo]);
      });

      it('counts the global config when a rewritten folder was forgotten', async () => {
        const id = 'session-scripts-config-tree';
        await writeFile(global(), PAGER);
        await recordSessionTreeWrite({ sessionId: id } as ToolContext, outside);
        for (let index = 0; index < 201; index++) {
          await recordSessionTreeWrite({ sessionId: id } as ToolContext, join(root, `tree-${index}`));
        }
        expect(await configWrites(id)).toEqual([repo]);
      });
    });
  });

  it('treats a session whose records were evicted as overflowed', async () => {
    const id = 'session-scripts-evicted';
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'nothing.txt'));
    for (let index = 0; index < 50; index++) {
      await recordSessionWrite({ sessionId: `filler-${index}` } as ToolContext, join(root, 'nothing.txt'));
    }
    expect(await sessionScriptRun('bash data.txt', root, id)).toMatchObject({ untracked: true });
    for (let index = 0; index < 50; index++) forgetSessionWrites(`filler-${index}`);
    forgetSessionWrites(id);
    forgetSessionWrites(session);
  });

  it('counts a file under a rewritten folder as written', async () => {
    const id = 'session-scripts-tree';
    await recordSessionTreeWrite({ sessionId: id } as ToolContext, join(root, 'tools'));
    expect(await runs('python3 tools/go.py', id)).toEqual(['tools/go.py']);
    expect(await runs('bash data.txt', id)).toBeNull();
    expect(await runs('cd tools && ./missing.sh', id)).toBeNull();
  });

  it('flags git after a folder holding a repository is rewritten', async () => {
    const id = 'session-scripts-tree-hooks';
    await recordSessionTreeWrite({ sessionId: id } as ToolContext, join(root, 'repo'));
    expect((await sessionScriptRun('git status', join(root, 'repo'), id))?.hooks).toHaveLength(1);
  });

  it('forgets a closed session', async () => {
    const id = 'session-scripts-closed';
    await recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'setup.sh'));
    forgetSessionWrites(id);
    expect(await sessionScriptRun('bash setup.sh', root, id)).toBeNull();
  });

  describe.each(['constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty'])('a command named %s', name => {
    const id = 'session-scripts-own-keys';
    beforeAll(() => recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'run.sh')));

    it('is not a project-file runner', async () => {
      expect(await runs(`${name} x`, id)).toBeNull();
      expect(await runs(`${name} -C sub x`, id)).toBeNull();
      expect(await runs(`FOO=./run.sh ${name}`, id)).toBeNull();
    });

    it('does not hide a session script run in the same command', async () => {
      expect(await runs(`./run.sh; ${name}`, id)).toEqual(['./run.sh']);
      expect(await runs(`${name}; ./run.sh`, id)).toEqual(['./run.sh']);
      expect(await runs(`${name} && npx ${name} && ./run.sh`, id)).toEqual(['./run.sh']);
    });
  });
});

describe('session writes across a restart', () => {
  let root: string;
  const saved = new Map<string, unknown>();
  const store = {
    loadSessionWrites: async (id: string) => saved.get(id) ?? null,
    saveSessionWrites: async (id: string, writes: unknown) => void saved.set(id, structuredClone(writes)),
    deleteSessionWrites: async (id: string) => void saved.delete(id),
  };

  /** A fresh copy of the module, as after an app restart, reading the same store. */
  const relaunch = async () => {
    vi.resetModules();
    const fresh = await import('./sessionScripts');
    fresh.keepSessionWritesIn(store);
    return fresh;
  };

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-session-restart-')));
    await mkdir(join(root, 'out'));
    await writeFile(join(root, 'setup.sh'), 'x\n', 'utf8');
    await writeFile(join(root, 'out', 'run.sh'), 'x\n', 'utf8');
  });

  afterAll(() => rm(root, { recursive: true, force: true }));

  it('still asks in a resumed session, with the same generation', async () => {
    const before = await relaunch();
    const context = { sessionId: 'restart' } as ToolContext;
    await before.recordSessionWrite(context, join(root, 'setup.sh'));
    await before.recordSessionTreeWrite(context, join(root, 'out'));
    const first = await before.sessionScriptRun('bash setup.sh && bash out/run.sh', root, 'restart');

    const after = await relaunch();
    const resumed = await after.sessionScriptRun('bash setup.sh && bash out/run.sh', root, 'restart');
    expect(resumed?.names).toEqual(['setup.sh', 'out/run.sh']);
    expect(resumed?.generation).toBe(first?.generation);
    expect(await after.sessionScriptRun('bash setup.sh', root, 'other')).toBeNull();

    await after.recordSessionWrite(context, join(root, 'setup.sh'));
    expect((await after.sessionScriptRun('bash setup.sh', root, 'restart'))?.generation).not.toBe(first?.generation);
  });

  it('asks before any script run when the stored record does not read back', async () => {
    saved.set('corrupt', { files: 'nope' });
    const after = await relaunch();
    expect(await after.sessionScriptRun('bash setup.sh', root, 'corrupt')).toMatchObject({ untracked: true });
  });

  it('keeps the folders of forgotten writes, and treats a record without them as unknown', async () => {
    const repo = join(root, 'hooked');
    execFileSync('git', ['init', '-q', repo]);
    await writeFile(join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n', { mode: 0o755 });
    const before = await relaunch();
    for (const id of ['elsewhere', 'hook']) {
      const context = { sessionId: id } as ToolContext;
      if (id === 'hook') await before.recordSessionWrite(context, join(repo, '.git', 'hooks', 'pre-push'));
      for (let index = 0; index <= 201; index++) await before.recordSessionWrite(context, join(root, `f-${index}.txt`));
    }
    const unlisted = async (id: string): Promise<boolean | undefined> =>
      (await (await relaunch()).sessionScriptRun('git push', repo, id))?.bodies.unlisted;
    expect(await unlisted('elsewhere')).toBe(false);
    expect(await unlisted('hook')).toBe(true);
    const older = structuredClone(saved.get('elsewhere')) as Record<string, unknown>;
    delete older.forgottenIn;
    saved.set('older', older);
    expect(await unlisted('older')).toBe(true);
    saved.set('unreadable', { ...older, forgottenIn: [1] });
    expect(await unlisted('unreadable')).toBe(true);
  });

  it('keeps which folders git restored, and treats a record without them as rewritten', async () => {
    const repo = join(root, 'restored');
    execFileSync('git', ['init', '-q', repo]);
    await writeFile(join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n', { mode: 0o755 });
    const before = await relaunch();
    const context = { sessionId: 'restored' } as ToolContext;
    await before.recordSessionTreeWrite(context, repo, { restored: true });
    const run = async (id: string) => (await relaunch()).sessionScriptRun('git push', repo, id);
    const kept = await run('restored');
    expect(kept?.hooks).toHaveLength(1);
    expect(kept?.bodies.unlisted).toBe(false);
    const older = structuredClone(saved.get('restored')) as Record<string, unknown>;
    delete older.restored;
    saved.set('older', older);
    expect((await run('older'))?.bodies.unlisted).toBe(true);
    saved.set('unreadable', { ...older, restored: 'x' });
    expect((await run('unreadable'))?.bodies.unlisted).toBe(true);
    // Another write of the folder outweighs the restore, in either order.
    await before.recordSessionTreeWrite(context, repo);
    await before.recordSessionTreeWrite(context, repo, { restored: true });
    expect((await run('restored'))?.bodies.unlisted).toBe(true);
  });

  it('keeps which folders the contents of a script restored', async () => {
    const repo = join(root, 'content-restored');
    execFileSync('git', ['init', '-q', repo]);
    await writeFile(join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n', { mode: 0o755 });
    const before = await relaunch();
    const context = { sessionId: 'content-restored' } as ToolContext;
    await before.recordSessionWrite(context, join(repo, 'setup.sh'));
    await before.recordSessionTreeWrite(context, join(repo, '.husky'), { restored: true });
    await before.recordSessionTreeWrite(context, repo, { restored: true, fromContents: true });
    const command = 'f() { git push; }; f';
    const unlisted = async () =>
      (await (await relaunch()).sessionScriptRun(command, repo, 'content-restored'))?.bodies.unlisted;
    expect(await unlisted()).toBe(true);
    await before.recordSessionTreeWrite(context, repo, { restored: true });
    expect(await unlisted()).toBe(false);
  });

  it('removes the stored record when the session is deleted', async () => {
    const before = await relaunch();
    await before.recordSessionWrite({ sessionId: 'deleted' } as ToolContext, join(root, 'setup.sh'));
    await before.forgetSessionWrites('deleted');
    expect(saved.has('deleted')).toBe(false);
    expect(await (await relaunch()).sessionScriptRun('bash setup.sh', root, 'deleted')).toBeNull();
  });
});

describe('gitRunsConfiguredProgram', () => {
  it.each([
    ['git -c core.fsmonitor=./x status', 'core.fsmonitor'],
    ["git -c 'core.hooksPath=h' commit", 'core.hookspath'],
    ['sudo git -c core.sshCommand=ssh push', 'core.sshcommand'],
    ['git -c core.fsmonitor status', 'core.fsmonitor'],
    ['git --config-env core.hooksPath=H commit', 'core.hookspath'],
    ['git -c core.hooksPath=/dev/null -c core.fsmonitor=./x status', 'core.fsmonitor'],
    ['git -c core.fsmonitor=$X status', 'core.fsmonitor'],
  ])('flags %s', (command, key) => {
    expect(gitRunsConfiguredProgram([{ words: command }])?.toLowerCase()).toBe(key);
  });

  it.each([
    'git status',
    'git -c color.ui=never log',
    'echo -c core.fsmonitor=x',
    'git -c core.hooksPath=/dev/null commit -m x',
    "git -c 'core.fsmonitor=false' status",
  ])('ignores %s', command => {
    expect(gitRunsConfiguredProgram([{ words: command }])).toBeNull();
  });
});

describe('runsComputedCode', () => {
  it.each([
    'bash "$(dirname "$0")/y.sh"',
    '$tool --x',
    'bash ./y*.sh',
    'bash ./y.s?',
    'bash ./[y].sh',
    'bash ./{y,z}.sh',
    '~/y.sh',
    'cd - && ./y.sh',
    'cd ~- && ./y.sh',
    'bash "$OLDPWD/y.sh"',
  ])('says %s runs a file it names at run time', async script => {
    expect(await runsComputedCode(script)).toBe(true);
  });

  it.each(['bash ./y.sh', "python3 -c 'print({1})'", 'echo *.ts', "bash './y*.sh'", 'cd sub && ./y.sh'])(
    'says %s runs only files it names as typed',
    async script => {
      expect(await runsComputedCode(script)).toBe(false);
    }
  );
});
