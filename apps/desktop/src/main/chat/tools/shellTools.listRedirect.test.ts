import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hardFloor } from '../permissions/hardFloor';
import { permissionProtectedLocations } from '../protectedLocations';
import { scanShell } from './shellScan';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

// A redirect tree-sitter hangs on a whole list, pipeline, group, subshell or loop is a write of the statement it feeds.
describe('a redirect on a command list', () => {
  let base: string;
  let home: string;
  let proj: string;
  let context: ToolContext;

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-list-redirect-')));
    home = join(base, 'home');
    proj = join(home, 'proj');
    const userData = join(home, '.config', 'Bike4Mind');
    for (const folder of [userData, join(home, '.claude', 'hooks'), join(proj, '.claude'), join(proj, 'src')]) {
      await mkdir(folder, { recursive: true });
    }
    await writeFile(join(home, '.claude', 'settings.json'), '{}');
    // The scan lets commands reach the temp folder, so it must not contain the fixture.
    await mkdir(join(base, 'tmp'));
    vi.stubEnv('TMPDIR', join(base, 'tmp'));
    vi.stubEnv('HOME', home);
    context = {
      roots: [proj],
      workingDirectory: proj,
      signal: new AbortController().signal,
      protectedPaths: [userData],
      uncoverablePaths: permissionProtectedLocations(userData, home, join(base, 'managed'), { warn: () => {} }).paths(),
    };
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  });

  const floorStops = async (command: string): Promise<string[]> => {
    const floor = hardFloor(await shellApproval('bash_execute', { command }, context));
    return floor.kind === 'ask' ? floor.stops.map(([code]) => code) : [];
  };

  it.each([
    'cd ~/.claude/hooks && echo x > h',
    'cd ~/.claude && echo x >> CLAUDE.md',
    'cd .claude && echo x > settings.local.json',
    'true && echo x > ~/.claude/hooks/h',
    'false || echo x > ~/.claude/hooks/h',
    'cd ~/.claude/hooks && echo a | cat > h',
    'echo a | cat > ~/.claude/hooks/h',
    'cd ~/.claude/hooks; { echo x; } > h',
    'cd ~/.claude/hooks && { echo a; echo b; } > h',
    '{ echo x; } > ~/.claude/hooks/h',
    'cd ~/.claude/hooks; ( echo x ) > h',
    'cd ~/.claude/hooks && for i in 1; do echo $i; done > h',
  ])('holds a protected write: %s', async command => {
    expect(await floorStops(command)).toContain('protected-location');
  });

  it('holds a redirect whose target the scan cannot resolve after an || list', async () => {
    const stops = await floorStops('cd ~/.claude/hooks || echo x > h');
    expect(stops).toContain('settings-write-unfollowable');
  });

  it.each([
    ['cd src && echo x > out.txt', ['src/out.txt']],
    ['cd src && echo a | cat > out.txt', ['src/out.txt']],
    ['cd src; { echo x; } > out.txt', ['src/out.txt']],
    // A group's or subshell's redirect is opened before it runs, so its own cd does not move the target.
    ['{ cd src; echo x; } > out.txt', ['out.txt']],
    ['( cd src && echo x ) > out.txt', ['out.txt']],
    ['cd src && { cd ..; echo x; } > out.txt', ['src/out.txt']],
  ])('counts a write from where the receiving statement starts: %s', async (command, expected) => {
    const scan = await scanShell(command, proj, [proj]);
    expect(scan?.readOnly).toBe(false);
    expect(scan?.writes.map(path => path.slice(proj.length + 1)).sort()).toEqual(expected);
  });

  it('marks only the command the redirect feeds as writing', async () => {
    const scan = await scanShell('cd src && ls && echo x > out.txt', proj, [proj]);
    expect(scan?.commands.map(({ text, readOnly }) => [text, readOnly === true])).toEqual([
      ['ls', true],
      ['echo x', false],
    ]);
  });

  it.each(['cd src && ls > /dev/null', 'cd src && ls 2>&1', 'cd src && grep x < in.txt'])(
    'keeps a list read-only when its redirect writes no file: %s',
    async command => {
      expect((await scanShell(command, proj, [proj]))?.readOnly).toBe(true);
    }
  );
});
