import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaApiClient } from './MediaApiClient';
import { configureLinkedFolderStore, getLinkedFolder } from '../productions/linkedFolder';
import { addContextPaths, sniffContextMime } from './uploadPickedContext';

vi.mock('electron', () => ({ dialog: { showOpenDialog: vi.fn() } }));

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  configureLinkedFolderStore(null);
  await Promise.all(cleanup.splice(0).map(run => run()));
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const api = {} as ConstructorParameters<typeof MediaApiClient>[0];

async function workspace() {
  const directory = await mkdtemp(join(tmpdir(), 'upload-context-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const stubUpload = () =>
  vi
    .spyOn(MediaApiClient.prototype, 'uploadFile')
    .mockImplementation(async name => ({ id: `id-${name}` }) as Awaited<ReturnType<MediaApiClient['uploadFile']>>);

describe('sniffContextMime', () => {
  it('names images, PDF, video and text, and refuses the rest', () => {
    expect(sniffContextMime(PNG, 'a.png')).toBe('image/png');
    expect(sniffContextMime(Buffer.from('%PDF-1.7'), 'a.pdf')).toBe('application/pdf');
    expect(sniffContextMime(Buffer.from('\0\0\0\x18ftypmp42'), 'a.mp4')).toBe('video/mp4');
    expect(sniffContextMime(Buffer.from('hello'), 'a.md')).toBe('text/markdown');
    expect(sniffContextMime(Buffer.from('MZ\0\0'), 'a.exe')).toBeNull();
    expect(sniffContextMime(Buffer.from('a\0b'), 'a.txt')).toBeNull();
  });

  it('reads only video brands of the ftyp box as video', () => {
    expect(sniffContextMime(Buffer.from('\0\0\0\x14ftypqt  '), 'a.mov')).toBe('video/quicktime');
    for (const brand of ['heic', 'avif', 'mif1', 'M4A ']) {
      expect(sniffContextMime(Buffer.from(`\0\0\0\x18ftyp${brand}`), 'IMG_0001.HEIC')).toBeNull();
    }
  });
});

describe('addContextPaths', () => {
  it('uploads files and links a folder', async () => {
    const dir = await workspace();
    const folder = join(dir, 'project');
    await mkdir(folder);
    await writeFile(join(dir, 'shoe.png'), PNG);
    await writeFile(join(dir, 'spec.pdf'), '%PDF-1.7 body');
    configureLinkedFolderStore(null);
    const upload = stubUpload();
    const result = await addContextPaths({
      api,
      productionId: 'p1',
      paths: [join(dir, 'shoe.png'), join(dir, 'spec.pdf'), folder],
      stillCurrent: () => true,
    });
    expect(upload).toHaveBeenCalledTimes(2);
    expect(result.files).toEqual([
      { fileId: 'id-shoe.png', name: 'shoe.png', image: true },
      { fileId: 'id-spec.pdf', name: 'spec.pdf', image: false },
    ]);
    expect(result.folder).toBe(getLinkedFolder('p1'));
    expect(result.folder).toContain('project');
    expect(result.skipped).toEqual([]);
  });

  it('reports every path past the cap as skipped', async () => {
    const dir = await workspace();
    stubUpload();
    const paths = Array.from({ length: 51 }, (_, i) => join(dir, `missing-${i}.png`));
    const result = await addContextPaths({ api, productionId: 'p1', paths, stillCurrent: () => true });
    expect(result.skipped).toHaveLength(51);
    expect(result.skipped[50]).toEqual({ name: 'missing-50.png', reason: 'Add up to 50 at a time.' });
  });

  it('skips a file of an unsupported type without uploading it', async () => {
    const dir = await workspace();
    await writeFile(join(dir, 'tool.exe'), Buffer.from('MZ binary'));
    const upload = stubUpload();
    const result = await addContextPaths({
      api,
      productionId: 'p1',
      paths: [join(dir, 'tool.exe')],
      stillCurrent: () => true,
    });
    expect(upload).not.toHaveBeenCalled();
    expect(result.files).toEqual([]);
    expect(result.skipped[0]?.name).toBe('tool.exe');
  });

  it('resolves a symlink before reading, so only the real file is uploaded', async () => {
    const dir = await workspace();
    await writeFile(join(dir, 'real.png'), PNG);
    await symlink(join(dir, 'real.png'), join(dir, 'link.png'));
    const upload = stubUpload();
    const result = await addContextPaths({
      api,
      productionId: 'p1',
      paths: [join(dir, 'link.png')],
      stillCurrent: () => true,
    });
    expect(upload).toHaveBeenCalledWith('link.png', 'image/png', expect.any(Buffer));
    expect(result.files).toHaveLength(1);
  });

  it('stops when the account changed', async () => {
    const dir = await workspace();
    await writeFile(join(dir, 'shoe.png'), PNG);
    const upload = stubUpload();
    await expect(
      addContextPaths({ api, productionId: 'p1', paths: [join(dir, 'shoe.png')], stillCurrent: () => false })
    ).rejects.toThrow('Account changed.');
    expect(upload).not.toHaveBeenCalled();
  });
});
