import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { localHostFixture, type LocalHostFixture } from './__fixtures__/localHost';
import { HostTarballError, readHostTarball } from './hostTarball';

const BLOCK = 512;

type Entry = { name: string; data?: string; type?: string; prefix?: string; size?: number; magic?: string };

/** A ustar header as tar writes one; `size` and `magic` may lie, to build damaged archives. */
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

const errorOf = (gzipped: Buffer): unknown => {
  try {
    readHostTarball(gzipped);
    return null;
  } catch (error) {
    return error;
  }
};

describe('readHostTarball', () => {
  let fixture: LocalHostFixture | null = null;
  afterEach(async () => {
    await fixture?.dispose();
    fixture = null;
  });

  it('reads what the packager writes', async () => {
    fixture = await localHostFixture();
    const artifact = await fixture.artifact('1.0.0');
    const entries = readHostTarball(await readFile(artifact.tarballPath));
    expect(entries.map(entry => entry.path).sort()).toEqual(['b4m-host.cjs', 'lib/chunk.js']);
    expect(entries.find(entry => entry.path === 'b4m-host.cjs')?.data.toString()).toContain("'version'");
  });

  it('reads files, skips directories and joins the ustar prefix', () => {
    const entries = readHostTarball(
      tarball([
        { name: 'lib/', type: '5' },
        { name: 'a.js', data: 'a' },
        { name: 'b.js', prefix: 'lib', data: 'b'.repeat(600) },
      ])
    );
    expect(entries.map(entry => [entry.path, entry.data.length])).toEqual([
      ['a.js', 1],
      ['lib/b.js', 600],
    ]);
  });

  it.each([
    ['a path that climbs out', { name: '../evil.js', data: 'x' }],
    ['an absolute path', { name: '/etc/evil', data: 'x' }],
    ['a dot segment', { name: 'lib/./a.js', data: 'x' }],
    ['a non-ASCII-safe name', { name: 'a b.js', data: 'x' }],
    ['a symlink', { name: 'link', type: '2' }],
    ['a hard link', { name: 'link', type: '1' }],
    ['a device', { name: 'dev', type: '3' }],
    ['a non-ustar header', { name: 'a.js', data: 'x', magic: 'nope!\0' }],
  ])('rejects %s', (_what, entry) => {
    expect(errorOf(tarball([entry]))).toBeInstanceOf(HostTarballError);
  });

  it('rejects a damaged checksum', () => {
    const raw = Buffer.concat([header({ name: 'a.js', data: 'x' }), Buffer.alloc(BLOCK * 3)]);
    raw[0] = 'b'.charCodeAt(0);
    expect(errorOf(gzipSync(raw))).toBeInstanceOf(HostTarballError);
  });

  it('rejects a file listed twice', () => {
    expect(
      errorOf(
        tarball([
          { name: 'a.js', data: '1' },
          { name: 'a.js', data: '2' },
        ])
      )
    ).toBeInstanceOf(HostTarballError);
  });

  it('rejects an archive that ends inside a file or has no end marker', () => {
    const truncated = Buffer.concat([header({ name: 'a.js', size: 4096 }), Buffer.alloc(BLOCK)]);
    expect(errorOf(gzipSync(truncated))).toBeInstanceOf(HostTarballError);
    expect(errorOf(tarball([{ name: 'a.js', data: 'x' }], { end: false }))).toBeInstanceOf(HostTarballError);
  });

  it('rejects data that is not gzip', () => {
    expect(errorOf(Buffer.from('not gzip'))).toBeInstanceOf(HostTarballError);
  });
});
