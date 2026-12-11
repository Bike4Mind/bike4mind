import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { permissionProtectedLocations } from '../protectedLocations';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

// An arithmetic assignment changes the variable as `let` does, so an earlier binding of it no longer holds.
describe('a variable an arithmetic expression assigns', () => {
  let base: string;
  let home: string;
  let proj: string;
  let context: ToolContext;
  let permissionRoots: readonly string[];

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-arithmetic-assignment-')));
    home = join(base, 'home');
    proj = join(home, 'proj');
    const userData = join(home, '.config', 'Bike4Mind');
    for (const folder of [userData, join(home, '.claude'), join(home, '.ssh'), join(proj, 'src')]) {
      await mkdir(folder, { recursive: true });
    }
    await writeFile(join(proj, '.env'), 'X=1');
    execFileSync('git', ['init', '-q'], { cwd: proj });
    await mkdir(join(base, 'tmp'));
    vi.stubEnv('TMPDIR', join(base, 'tmp'));
    vi.stubEnv('HOME', home);
    permissionRoots = permissionProtectedLocations(userData, home, join(base, 'managed'), {
      warn: () => {},
    }).paths();
    context = {
      roots: [proj],
      workingDirectory: proj,
      signal: new AbortController().signal,
      protectedPaths: [userData],
      uncoverablePaths: permissionRoots,
    };
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  });

  const asked = async (command: string) => {
    const prompt = await shellApproval('bash_execute', { command }, context);
    return { codes: prompt.reasonCodes ?? [], auto: prompt.askInAuto === true, full: prompt.askInFull === true };
  };

  it.each([
    'A=src; ((A=1)); rm -rf $A',
    'A=src; : $((A=1)); rm -rf $A',
    'A=src; ((A++)); rm -rf $A',
    'A=src; ((--A)); rm -rf $A',
    'A=src; ((B=2, A+=1)); rm -rf $A',
    'A=src; exec {A}>f; rm -rf $A',
  ])('drops the binding, as let does: %j', async command => {
    const result = await asked(command);
    expect(result).toEqual(await asked('A=src; let A=1; rm -rf $A'));
    expect(result.codes).toContain('unfollowable');
    expect(result).toMatchObject({ auto: true, full: true });
  });

  it.each([
    'A=src; ((A==1)); rm -rf $A',
    'A=src; echo $((A+1)); rm -rf $A',
    'A=src; ((B=1)); rm -rf $A',
    'A=src; for ((i=0;i<2;i++)); do :; done; rm -rf $A',
  ])('keeps the binding when the expression does not assign it: %j', async command => {
    expect(await asked(command)).toEqual({ codes: ['recursive-delete'], auto: false, full: false });
  });
});
