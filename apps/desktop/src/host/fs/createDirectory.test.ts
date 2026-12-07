import { chmod, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDirectory } from './createDirectory';

let home: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'b4m-mkdir-')));
});

afterEach(async () => {
  await chmod(join(home, 'locked'), 0o755).catch(() => undefined);
  await rm(home, { recursive: true, force: true });
});

const create = (parent: string, name: string) => createDirectory(parent, name, { homeDirectory: home });

describe('createDirectory', () => {
  it('creates one folder and answers its absolute path, taking ~ and trimming the name', async () => {
    await mkdir(join(home, 'code'));
    await expect(create('~/code', '  app ')).resolves.toEqual({ ok: true, path: join(home, 'code', 'app') });
    expect((await stat(join(home, 'code', 'app'))).isDirectory()).toBe(true);
    await expect(create('~', 'notes')).resolves.toEqual({ ok: true, path: join(home, 'notes') });
  });

  it('refuses a name that exists, as a folder or a file', async () => {
    await mkdir(join(home, 'app'));
    await writeFile(join(home, 'file.txt'), 'x');
    await expect(create(home, 'app')).resolves.toEqual({ ok: false, reason: 'exists', path: join(home, 'app') });
    await expect(create(home, 'file.txt')).resolves.toMatchObject({ ok: false, reason: 'exists' });
  });

  it('never creates a missing parent', async () => {
    await expect(create('~/gone/deeper', 'app')).resolves.toMatchObject({ ok: false, reason: 'notFound' });
    await expect(stat(join(home, 'gone'))).rejects.toThrow();
  });

  it('refuses a file as the parent', async () => {
    await writeFile(join(home, 'file.txt'), 'x');
    await expect(create('~/file.txt', 'app')).resolves.toMatchObject({ ok: false, reason: 'notDirectory' });
  });

  it.each(['', '   ', '.', '..', 'a/b', '../escape', 'a\\b', 'nul\0byte', 'a'.repeat(256), '\u00e9'.repeat(128)])(
    'refuses the name %j',
    async name => {
      await expect(create(home, name)).resolves.toEqual({ ok: false, reason: 'invalidName', path: home });
    }
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports a parent it cannot write to',
    async () => {
      await mkdir(join(home, 'locked'));
      await chmod(join(home, 'locked'), 0o500);
      await expect(create('~/locked', 'app')).resolves.toMatchObject({ ok: false, reason: 'permissionDenied' });
    }
  );

  it('takes a name of exactly 255 bytes', async () => {
    await expect(create(home, 'a'.repeat(255))).resolves.toMatchObject({ ok: true });
  });

  it.skipIf(process.platform === 'win32')('reports a path past the system limit as too long', async () => {
    // A parent just under PATH_MAX (1024 on macOS, 4096 on Linux), so only the new name overflows it.
    const pathMax = process.platform === 'darwin' ? 1024 : 4096;
    let parent = home;
    while (parent.length + 201 < pathMax - 100) {
      parent = join(parent, 'd'.repeat(200));
    }
    parent = join(parent, 'e'.repeat(pathMax - 100 - parent.length - 1));
    await mkdir(parent, { recursive: true });
    await expect(create(parent, 'n'.repeat(200))).resolves.toMatchObject({ ok: false, reason: 'nameTooLong' });
  });
});
