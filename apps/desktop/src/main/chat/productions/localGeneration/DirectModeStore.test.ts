import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

  it('keeps the chosen voice across instances and across a modes write', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'b4m-direct-modes-')), 'modes.json');
    const store = new DirectModeStore(path);
    await store.writeVoice(A, 'bf_emma');
    await store.write(A, { voiceover: 'local' });
    await store.writeVoice(A, 'not a voice');
    const reread = new DirectModeStore(path);
    expect(await reread.readVoice(A)).toBe('bf_emma');
    expect(await reread.read(A)).toEqual({ voiceover: 'local' });
    expect(await reread.readVoice(B)).toBeUndefined();
  });

  it('keeps the look across instances and other writes, until null clears it', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'b4m-direct-modes-')), 'modes.json');
    const store = new DirectModeStore(path);
    await store.writeLook(A, 'cinematic');
    await store.write(A, { clips: 'local' });
    const reread = new DirectModeStore(path);
    expect(await reread.readLook(A)).toBe('cinematic');
    await reread.writeLook(A, null);
    expect(await new DirectModeStore(path).readLook(A)).toBeUndefined();
    expect(await new DirectModeStore(path).read(A)).toEqual({ clips: 'local' });
    await writeFile(path, JSON.stringify({ [A]: { look: 'no-such-look' } }));
    expect(await new DirectModeStore(path).readLook(A)).toBeUndefined();
  });

  it('does not publish a template change if writing it fails and can retry it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'b4m-direct-modes-'));
    const path = join(dir, 'modes.json');
    try {
      const store = new DirectModeStore(path);
      await store.writeLook(A, 'cinematic');
      await mkdir(`${path}.tmp`);
      await expect(store.writeLook(A, null)).rejects.toThrow();
      expect(await store.readLook(A)).toBe('cinematic');
      await rm(`${path}.tmp`, { recursive: true });
      await store.writeLook(A, null);
      expect(await new DirectModeStore(path).readLook(A)).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports an unreadable saved template file without overwriting it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'b4m-direct-modes-'));
    const path = join(dir, 'modes.json');
    try {
      await writeFile(path, '{');
      const store = new DirectModeStore(path);
      await expect(store.readLook(A)).rejects.toThrow('Saved video templates');
      await expect(store.writeLook(A, 'cinematic')).rejects.toThrow('Saved video templates');
      expect(await readFile(path, 'utf8')).toBe('{');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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

describe('DirectModeStore context and last brief', () => {
  it('keeps the context files and last directed brief across a restart, beside the modes', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'direct-context-')), 'modes.json');
    const id = 'a'.repeat(24);
    const files = [{ fileId: 'b'.repeat(24), name: 'spec.pdf', image: false }];
    const store = new DirectModeStore(path);
    await store.writeFiles(id, files);
    await store.writeDirectedBrief(id, 'A shoe ad');
    await store.write(id, { images: 'local' });
    const reopened = new DirectModeStore(path);
    expect(await reopened.readFiles(id)).toEqual(files);
    expect(await reopened.readDirectedBrief(id)).toBe('A shoe ad');
    expect(await reopened.read(id)).toEqual({ images: 'local' });
  });
});
