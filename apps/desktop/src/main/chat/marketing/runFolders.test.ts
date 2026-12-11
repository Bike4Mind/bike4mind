import { mkdir, mkdtemp, realpath, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RUN_FOLDER_RETENTION_MS } from './caps';
import { PRODUCT_MUSIC_FOLDER, pruneRunFolders } from './runFolders';

describe('pruneRunFolders', () => {
  it("deletes old run folders but keeps the product's music bed folder", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-prune-')));
    const now = new Date('2026-12-11T00:00:00.000Z');
    const old = new Date(now.getTime() - RUN_FOLDER_RETENTION_MS - 60_000);
    const oldRun = join(root, 'p1', '20261101000000-abcdef');
    const music = join(root, 'p1', PRODUCT_MUSIC_FOLDER);
    for (const folder of [oldRun, music]) {
      await mkdir(folder, { recursive: true });
      await utimes(folder, old, old);
    }

    expect(await pruneRunFolders(root, now, [], () => undefined)).toBe(1);
    await expect(stat(oldRun)).rejects.toThrow();
    expect((await stat(music)).isDirectory()).toBe(true);
  });
});
