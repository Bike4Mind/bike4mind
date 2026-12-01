import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCurrentPointer, writeCurrentPointer } from './currentPointer';

let directory: string;
let path: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'b4m-pointer-'));
  path = join(directory, 'current.json');
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('current.json', () => {
  it('reads absent before any write', async () => {
    expect(await readCurrentPointer(path)).toEqual({ state: 'absent' });
  });

  it('writes, replaces and reads back a pointer, leaving no temporary file', async () => {
    await writeCurrentPointer(path, { schema: 1, version: '1.0.0', previous: null }, 'a');
    await writeCurrentPointer(path, { schema: 1, version: '1.1.0', previous: '1.0.0' }, 'b');
    expect(await readCurrentPointer(path)).toEqual({
      state: 'present',
      pointer: { schema: 1, version: '1.1.0', previous: '1.0.0' },
    });
    expect(await readdir(directory)).toEqual(['current.json']);
  });

  it.each([
    ['not JSON', '{'],
    ['another schema', JSON.stringify({ schema: 2, version: '1.0.0', previous: null })],
    ['a version that is not one', JSON.stringify({ schema: 1, version: '../x', previous: null })],
  ])('reads %s as unreadable', async (_what, raw) => {
    await writeFile(path, raw);
    expect(await readCurrentPointer(path)).toEqual({ state: 'unreadable' });
  });

  it('removes its temporary file when the write fails', async () => {
    const missing = join(directory, 'missing', 'current.json');
    await expect(
      writeCurrentPointer(missing, { schema: 1, version: '1.0.0', previous: null }, 'a')
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(directory)).toEqual([]);
  });
});
