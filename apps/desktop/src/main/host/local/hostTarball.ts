import { gunzipSync } from 'node:zlib';

/*
 * Reads the host program's tarball (scripts/host-artifact.cjs packTarball) in Node, so this
 * computer's install needs no tar process. Only what that packer writes is accepted: ustar
 * regular files and directories with short relative ASCII paths. Anything else (a link, a device,
 * a path that climbs out with `..`, a bad checksum) rejects the whole archive.
 */

const BLOCK = 512;
/** The packer's path rule (tarHeader in host-artifact.cjs). */
const PATH_PATTERN = /^[A-Za-z0-9._/-]+$/;

export type TarballEntry = { path: string; data: Buffer };

export class HostTarballError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostTarballError';
  }
}

const field = (header: Buffer, start: number, length: number): string => {
  const raw = header.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? length : end).toString('ascii');
};

function octal(header: Buffer, start: number, length: number, what: string): number {
  const text = field(header, start, length).trim();
  if (!/^[0-7]+$/.test(text)) throw new HostTarballError(`The host tarball has a bad ${what} field`);
  return Number.parseInt(text, 8);
}

function checksumMatches(header: Buffer): boolean {
  const recorded = octal(header, 148, 8, 'checksum');
  let sum = 0;
  for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0);
  return sum === recorded;
}

/** A relative path that stays inside the directory it is unpacked into. */
function safePath(raw: string): string {
  const path = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  const segments = path.split('/');
  if (!PATH_PATTERN.test(path) || segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new HostTarballError(`The host tarball names a path it may not unpack: ${JSON.stringify(raw)}`);
  }
  return path;
}

/** The regular files in the gzipped tarball `gzipped`, in archive order; directories are implied by their paths. */
export function readHostTarball(gzipped: Buffer): TarballEntry[] {
  let tar: Buffer;
  try {
    tar = gunzipSync(gzipped);
  } catch (error) {
    throw new HostTarballError(
      `The host tarball is not gzip data: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const entries: TarballEntry[] = [];
  const seen = new Set<string>();
  let offset = 0;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every(byte => byte === 0)) return entries;
    if (field(header, 257, 6) !== 'ustar' || !checksumMatches(header)) {
      throw new HostTarballError(`The host tarball has a damaged header at byte ${offset}`);
    }
    const prefix = field(header, 345, 155);
    const name = field(header, 0, 100);
    const path = safePath(prefix === '' ? name : `${prefix}/${name}`);
    const size = octal(header, 124, 12, 'size');
    const type = field(header, 156, 1);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new HostTarballError(`The host tarball ends inside ${path}`);
    if (type === '0' || type === '') {
      if (seen.has(path)) throw new HostTarballError(`The host tarball holds ${path} twice`);
      seen.add(path);
      entries.push({ path, data: tar.subarray(dataStart, dataEnd) });
    } else if (type !== '5') {
      throw new HostTarballError(`The host tarball holds ${path} as type ${JSON.stringify(type)}, not a file`);
    }
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
  }
  throw new HostTarballError('The host tarball has no end-of-archive marker');
}
