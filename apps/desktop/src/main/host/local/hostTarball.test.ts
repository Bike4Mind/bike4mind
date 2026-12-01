import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { localHostFixture, type LocalHostFixture } from './__fixtures__/localHost';
import { HostTarballError, readHostTarball, type ManifestFile } from './hostTarball';

const BLOCK = 512;

type Entry = { name: string; data?: string; type?: string; prefix?: string; size?: number; magic?: string };

/** A ustar header as the packer writes one; `size`, `magic` and `prefix` may lie, to build bad archives. */
function header(entry: Entry): Buffer {
  const block = Buffer.alloc(BLOCK, 0);
  const data = Buffer.from(entry.data ?? '');
  block.write(entry.name, 0, 'ascii');
  block.write('0000644\0', 100, 'ascii');
  block.write('0000000\0', 108, 'ascii');
  block.write('0000000\0', 116, 'ascii');
  block.write(`${(entry.size ?? data.length).toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  block.write('00000000000\0', 136, 'ascii');
  block.write(entry.type ?? '0', 156, 'ascii');
  block.write(entry.magic ?? 'ustar\0', 257, 'ascii');
  block.write('00', 263, 'ascii');
  if (entry.prefix) block.write(entry.prefix, 345, 'ascii');
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return block;
}

function tarball(entries: Entry[], options: { end?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? '');
    parts.push(header(entry), data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK));
  }
  if (options.end !== false) parts.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(parts));
}

/** The manifest list for the regular files among `entries`. */
const listed = (entries: Entry[]): ManifestFile[] =>
  entries
    .filter(entry => (entry.type ?? '0') === '0')
    .map(entry => ({ path: entry.name, size: Buffer.byteLength(entry.data ?? '') }));

/**
 * Listed empty files: each leaves a block of room under the inflate bound, so an archive with one
 * stray entry gets past the bound and the check a test means to reach is the one that refuses.
 */
const ROOM: Entry[] = ['r1', 'r2', 'r3'].map(name => ({ name, data: '' }));

function errorOf(gzipped: Buffer, files: ManifestFile[]): unknown {
  try {
    readHostTarball(gzipped, files);
    return null;
  } catch (error) {
    return error;
  }
}

function expectRefused(gzipped: Buffer, files: ManifestFile[], reason: RegExp): void {
  const error = errorOf(gzipped, files);
  expect(error).toBeInstanceOf(HostTarballError);
  expect((error as HostTarballError).message).toMatch(reason);
}

describe('readHostTarball', () => {
  let fixture: LocalHostFixture | null = null;
  afterEach(async () => {
    await fixture?.dispose();
    fixture = null;
  });

  it('reads back exactly what the packager packed (round trip)', async () => {
    fixture = await localHostFixture();
    const artifact = await fixture.artifact('1.0.0');
    const manifest = JSON.parse(await readFile(join(artifact.tarballPath, '..', 'manifest.json'), 'utf8')) as {
      files: ManifestFile[];
    };
    const entries = readHostTarball(await readFile(artifact.tarballPath), manifest.files);
    expect(entries.map(entry => ({ path: entry.path, size: entry.data.length }))).toEqual(manifest.files);
    expect(entries.find(entry => entry.path === 'b4m-host.cjs')?.data.toString()).toContain("'version'");
  });

  it('reads files and the directories they sit in', () => {
    const entries: Entry[] = [
      { name: 'a.js', data: 'a' },
      { name: 'lib/', type: '5' },
      { name: 'lib/b.js', data: 'b'.repeat(600) },
    ];
    expect(readHostTarball(tarball(entries), listed(entries)).map(entry => [entry.path, entry.data.length])).toEqual([
      ['a.js', 1],
      ['lib/b.js', 600],
    ]);
  });

  const PATH = /may not unpack/;
  const TYPE = /not a file/;
  it.each<[string, Entry, RegExp]>([
    ['a path that climbs out', { name: '../evil.js', data: 'x' }, PATH],
    ['a path that climbs out midway', { name: 'lib/../../evil.js', data: 'x' }, PATH],
    ['an absolute path', { name: '/etc/evil', data: 'x' }, PATH],
    ['a dot segment', { name: 'lib/./a.js', data: 'x' }, PATH],
    ['a name with a space', { name: 'a b.js', data: 'x' }, PATH],
    ['a symlink', { name: 'link', type: '2' }, TYPE],
    ['a hard link', { name: 'link', type: '1' }, TYPE],
    ['a character device', { name: 'dev', type: '3' }, TYPE],
    ['a block device', { name: 'dev', type: '4' }, TYPE],
    ['a fifo', { name: 'fifo', type: '6' }, TYPE],
    ['an old-style file type', { name: 'a.js', data: 'x', type: '\0' }, TYPE],
    ['a pax header', { name: 'pax', type: 'x', data: 'x' }, TYPE],
    ['a long path in the prefix field', { name: 'a.js', data: 'x', prefix: 'lib' }, /long path/],
    ['a non-ustar header', { name: 'a.js', data: 'x', magic: 'nope!\0' }, /damaged header/],
  ])('refuses %s', (_what, entry, reason) => {
    expectRefused(tarball([entry]), [{ path: 'a.js', size: 1 }], reason);
  });

  it('refuses a file its manifest does not list', () => {
    const entries: Entry[] = [...ROOM, { name: 'a.js', data: 'a' }];
    expectRefused(tarball([...entries, { name: 'extra.js', data: 'x' }]), listed(entries), /does not list/);
  });

  it('refuses an archive missing a listed file', () => {
    const entries: Entry[] = [{ name: 'a.js', data: 'a' }];
    expectRefused(tarball(entries), [...listed(entries), { path: 'b.js', size: 1 }], /missing b\.js/);
  });

  it('refuses a file at another size than its manifest lists', () => {
    expectRefused(tarball([{ name: 'a.js', data: 'ab' }]), [{ path: 'a.js', size: 1 }], /at 2 bytes, not the 1/);
  });

  it('refuses a directory no listed file sits in', () => {
    const entries: Entry[] = [...ROOM, { name: 'other/', type: '5' }, { name: 'a.js', data: 'a' }];
    expectRefused(tarball(entries), listed(entries), /directory other that no listed file/);
  });

  it('refuses a file listed twice, in the archive or in the manifest', () => {
    const twice: Entry[] = [
      { name: 'a.js', data: '1' },
      { name: 'a.js', data: '2' },
    ];
    expectRefused(tarball([...ROOM, ...twice]), listed([...ROOM, twice[0]]), /holds a\.js twice/);
    expectRefused(tarball([twice[0]]), listed(twice), /manifest lists a file twice/);
  });

  it('refuses a manifest path it could not unpack safely', () => {
    expectRefused(tarball([{ name: 'a.js', data: 'a' }]), [{ path: '../a.js', size: 1 }], /may not unpack/);
  });

  it('refuses to inflate past the sizes its manifest lists', () => {
    const bomb = gzipSync(Buffer.concat([header({ name: 'a.js', size: 1 }), Buffer.alloc(64 * 1024 * 1024)]));
    expectRefused(bomb, [{ path: 'a.js', size: 1 }], /within its listed size/);
  });

  it('refuses a damaged checksum', () => {
    const raw = Buffer.concat([header({ name: 'a.js', data: 'x' }), Buffer.from('x'), Buffer.alloc(BLOCK * 3 - 1)]);
    raw[0] = 'b'.charCodeAt(0);
    expectRefused(gzipSync(raw), [{ path: 'a.js', size: 1 }], /damaged header/);
  });

  it('refuses an archive that ends inside a file or has no end marker', () => {
    const truncated = gzipSync(Buffer.concat([header({ name: 'a.js', size: 4096 }), Buffer.alloc(BLOCK)]));
    expectRefused(truncated, [{ path: 'a.js', size: 4096 }], /ends inside a\.js/);
    expectRefused(
      tarball([{ name: 'a.js', data: 'x' }], { end: false }),
      [{ path: 'a.js', size: 1 }],
      /end-of-archive/
    );
  });

  it('refuses data that is not gzip', () => {
    expectRefused(Buffer.from('not gzip'), [], /not gzip/);
  });
});
