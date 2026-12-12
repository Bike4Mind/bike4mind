import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LinkedReadSnapshots } from './linkedReadSnapshots';

describe('LinkedReadSnapshots', () => {
  let base: string;
  let granted: string;
  let store: string;
  let snapshots: LinkedReadSnapshots;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-snapshot-')));
    granted = join(base, 'granted');
    store = join(base, 'store');
    await mkdir(granted, { recursive: true });
    await mkdir(store, { recursive: true });
    await writeFile(join(store, 'a.md'), 'a\n');
    await writeFile(join(store, 'b.md'), 'b\n');
    snapshots = new LinkedReadSnapshots(() => ({ protectedPaths: [], home: join(base, 'home') }));
  });

  afterEach(() => rm(base, { recursive: true, force: true }));

  it('keeps the links that existed when the folder was first allowed', async () => {
    await symlink(join(store, 'a.md'), join(granted, 'a.md'));
    expect(await snapshots.targets([granted], [])).toEqual([join(store, 'a.md')]);
  });

  it('does not add a link made after the folder was allowed', async () => {
    await symlink(join(store, 'a.md'), join(granted, 'a.md'));
    await snapshots.targets([granted], []);
    await symlink(join(store, 'b.md'), join(granted, 'b.md'));
    expect(await snapshots.targets([granted], [])).toEqual([join(store, 'a.md')]);
  });

  it('rereads a folder the user allows again at that moment', async () => {
    await snapshots.targets([granted], []);
    await symlink(join(store, 'b.md'), join(granted, 'b.md'));
    expect(await snapshots.targets([granted], [], { refresh: true })).toEqual([join(store, 'b.md')]);
  });

  it('drops a kept target that is no longer its own real path', async () => {
    await symlink(join(store, 'a.md'), join(granted, 'a.md'));
    await snapshots.targets([granted], []);
    await rename(join(store, 'a.md'), join(store, 'moved.md'));
    await symlink(join(store, 'b.md'), join(store, 'a.md'));
    expect(await snapshots.targets([granted], [])).toEqual([]);
  });

  it('reads a skill folder one level deeper, and keeps that reading', async () => {
    await mkdir(join(granted, 'skill'), { recursive: true });
    await symlink(join(store, 'a.md'), join(granted, 'skill', 'SKILL.md'));
    expect(await snapshots.targets([], [granted])).toEqual([join(store, 'a.md')]);
    await symlink(join(store, 'b.md'), join(granted, 'skill', 'OTHER.md'));
    expect(await snapshots.targets([], [granted])).toEqual([join(store, 'a.md')]);
  });
});
