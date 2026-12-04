import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { toolProtectedLocations } from '../protectedLocations';
import type { ToolContext } from './types';
import { resolveWritablePath } from './writeTools';

/** The real userData protection, as the host builds it, with a marketing run folder inside it. */
describe('resolveWritablePath under the marketing run-folder carve-out', () => {
  let userData: string;
  let runFolder: string;
  let otherRun: string;
  let granted: string[];

  const context = (withCarveOut: boolean): ToolContext => ({
    roots: [userData],
    signal: new AbortController().signal,
    protectedPaths: toolProtectedLocations(userData, { warn: () => undefined }).paths(),
    ...(withCarveOut ? { writableUnderProtected: () => granted } : {}),
  });

  beforeEach(async () => {
    userData = join(await realpath(await mkdtemp(join(tmpdir(), 'b4m-run-folder-'))), 'userData');
    runFolder = join(userData, 'marketing', 'a1b2c3d4e5f6', 'run-1');
    otherRun = join(userData, 'marketing', 'a1b2c3d4e5f6', 'run-0');
    await mkdir(runFolder, { recursive: true });
    await mkdir(otherRun, { recursive: true });
    granted = [runFolder];
  });

  it('lets a granted session write inside its own run folder', async () => {
    const target = join(runFolder, 'composition-9x16', 'index.html');
    await expect(resolveWritablePath(target, context(true))).resolves.toBe(target);
  });

  it('refuses a write elsewhere under userData, or in another run folder', async () => {
    await expect(resolveWritablePath(join(userData, 'marketing-state.json'), context(true))).rejects.toThrow(
      /protected location/
    );
    await expect(resolveWritablePath(join(otherRun, 'index.html'), context(true))).rejects.toThrow(
      /protected location/
    );
  });

  it('refuses the run folder itself as a target', async () => {
    await expect(resolveWritablePath(runFolder, context(true))).rejects.toThrow(/protected location/);
  });

  it('leaves a session without a grant exactly as before', async () => {
    await expect(resolveWritablePath(join(runFolder, 'index.html'), context(false))).rejects.toThrow(
      /protected location/
    );
  });

  it('re-checks at execution: a link planted in the run folder after approval is refused', async () => {
    const target = join(runFolder, 'out', 'state.json');
    await expect(resolveWritablePath(target, context(true))).resolves.toBe(target);

    await symlink(userData, join(runFolder, 'out'));

    await expect(resolveWritablePath(target, context(true))).rejects.toThrow(/protected location/);
  });

  it('re-checks at execution: a run folder replaced by a link to userData is no carve-out', async () => {
    const approvedWith = context(true);
    await expect(resolveWritablePath(join(runFolder, 'index.html'), approvedWith)).resolves.toBeDefined();

    await rm(runFolder, { recursive: true });
    await symlink(userData, runFolder);

    await expect(resolveWritablePath(join(runFolder, 'marketing-state.json'), approvedWith)).rejects.toThrow(
      /protected location/
    );
    await expect(resolveWritablePath(join(userData, 'x'), approvedWith)).rejects.toThrow(/protected location/);
  });

  it('re-checks at execution: a grant revoked after approval closes the folder', async () => {
    const target = join(runFolder, 'index.html');
    const approvedWith = context(true);
    await expect(resolveWritablePath(target, approvedWith)).resolves.toBe(target);

    granted = [];

    await expect(resolveWritablePath(target, approvedWith)).rejects.toThrow(/protected location/);
  });
});
