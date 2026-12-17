import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DirectModeStore } from './DirectModeStore';

const A = 'a'.repeat(24);
const B = 'b'.repeat(24);

describe('DirectModeStore', () => {
  it('keeps only the local steps per production, across instances', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'b4m-direct-modes-')), 'modes.json');
    const store = new DirectModeStore(path);
    expect(await store.read(A)).toEqual({});
    await store.write(A, { clips: 'local', voiceover: 'cloud' });
    await store.write(B, { music: 'local' });
    await store.write(B, { music: 'cloud' });
    const reread = new DirectModeStore(path);
    expect(await reread.read(A)).toEqual({ clips: 'local' });
    expect(await reread.read(B)).toEqual({});
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ [A]: { clips: 'local' } });
  });

  it('drops malformed entries and survives an unreadable file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'b4m-direct-modes-'));
    const path = join(dir, 'modes.json');
    await writeFile(path, JSON.stringify({ [A]: { clips: 'local', bogus: 'local' }, 'not-an-id': { clips: 'local' } }));
    expect(await new DirectModeStore(path).read(A)).toEqual({ clips: 'local' });
    await writeFile(join(dir, 'broken.json'), '{');
    expect(await new DirectModeStore(join(dir, 'broken.json')).read(A)).toEqual({});
  });

  it('warns about an unreadable file and never overwrites it', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'b4m-direct-modes-')), 'modes.json');
    await writeFile(path, '{');
    const warn = vi.fn();
    const store = new DirectModeStore(path, warn);
    await store.write(A, { clips: 'local' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await readFile(path, 'utf8')).toBe('{');
  });
});
