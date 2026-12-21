import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

let root: string;
let context: ToolContext;
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-pwd-binding-')));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'notes.txt'), 'hello\n');
  execFileSync('git', ['init', '-q', root]);
  context = { roots: [root], workingDirectory: root, signal: new AbortController().signal };
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const codesFor = async (command: string) =>
  (await shellApproval('bash_execute', { command }, context)).reasonCodes ?? [];

describe('shell scan variables built from $PWD', () => {
  it.each([
    'W=$PWD/out; mkdir -p $W && cat a.tar | tar -x -C $W',
    'W=${PWD}/out; mkdir -p $W && cat a.tar | tar -x -C $W',
    'A=$PWD/out; B=$A/inner; mkdir -p $B && cat a.tar | tar -x -C $B',
    'A=out; B=$PWD/$A; cat a.tar | tar -x -C $B',
  ])('does not reach a protected location for %s', async command => {
    expect(await codesFor(command)).not.toContain('protected-location');
  });

  it.each([
    'W=$PWD/.claude; echo x > $W/settings.json',
    'A=.claude; W=$PWD/$A; echo x > $W/settings.json',
    'W=$PWD/out; cat a.tar | tar -x -C $UNSET',
    'W=$(pwd)/out; cat a.tar | tar -x -C $W',
    'W=$PWD/$NAME; cat a.tar | tar -x -C $W',
    'W=~/out; cat a.tar | tar -x -C $W',
    'W=$PWD/*; cat a.tar | tar -x -C $W',
    'W=$PWD/{x..x}; cat a.tar | tar -x -C $W',
    'W=$PWD/{.claude,x}; cat a.tar | tar -x -C $W',
    'W=$OLDPWD/out; cat a.tar | tar -x -C $W',
    'W=$HOME/out; cat a.tar | tar -x -C $W',
    'W=${PWD:-d}/out; cat a.tar | tar -x -C $W',
    'W=${PWD/a/b}/out; cat a.tar | tar -x -C $W',
    'W=${PWD%/*}/out; cat a.tar | tar -x -C $W',
    'W="$PWD/out"; cat a.tar | tar -x -C $W',
    "W='$PWD/out'; cat a.tar | tar -x -C $W",
    'W=$PWD/o\\ut; cat a.tar | tar -x -C $W',
    'W=$PWD/a cat a.tar | tar -x -C $W',
    'export W=$PWD/out; cat a.tar | tar -x -C $W',
    'W=$PWD/out; W+=/x; cat a.tar | tar -x -C $W',
    'echo | W=$PWD/out; cat a.tar | tar -x -C $W',
    'if true; then W=$PWD/out; fi; cat a.tar | tar -x -C $W',
    'false && W=$PWD/out; cat a.tar | tar -x -C $W',
    'cd $UNKNOWN; W=$PWD/out; cat a.tar | tar -x -C $W',
    'PWD=/tmp; W=$PWD/a; cat a.tar | tar -x -C $W',
    'W=$PWD/out; W=$PWD/other; cat a.tar | tar -x -C $W',
    'true && W=$PWD/out; cat a.tar | tar -x -C $W',
  ])('still reaches a protected location for %s', async command => {
    expect(await codesFor(command)).toContain('protected-location');
  });
});
