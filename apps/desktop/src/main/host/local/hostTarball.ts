import { gunzipSync } from 'node:zlib';

/*
 * Reads the host program's tarball in Node, so this computer's install needs no tar process. It is
 * the strict mirror of scripts/host-artifact.cjs packTarball and tarHeader, which write the format
 * themselves (no system tar): ustar headers, regular files ('0') and directories ('5') only, short
 * relative ASCII paths in the name field. Anything else (a link, a device, a prefix field, a path
 * that climbs out with `..`, a bad checksum, a file the manifest does not list) rejects the whole
 * archive. Must stay in sync with that packer.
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

export type ManifestFile = { path: string; size: number };

/** Every directory a listed file sits in, as the packer writes one entry for each. */
function directoriesOf(files: readonly ManifestFile[]): Set<string> {
  const directories = new Set<string>();
  for (const { path } of files) {
    const segments = path.split('/');
    for (let depth = 1; depth < segments.length; depth++) directories.add(segments.slice(0, depth).join('/'));
  }
  return directories;
}

/**
 * The files of the gzipped tarball `gzipped`, which must hold exactly `files` (the manifest's list):
 * each at its listed size, none missing, nothing else but the directories those files sit in. The
 * caller has already checked the tarball's hash against the manifest. Unpacked output is bounded by
 * the listed sizes, so a damaged archive cannot inflate past them.
 */
export function readHostTarball(gzipped: Buffer, files: readonly ManifestFile[]): TarballEntry[] {
  const expected = new Map(files.map(file => [safePath(file.path), file.size]));
  if (expected.size !== files.length) throw new HostTarballError('The host manifest lists a file twice');
  const directories = directoriesOf(files);
  const listedBytes = [...expected.values()].reduce((total, size) => total + size, 0);
  // A header and at most one block of padding per file, a header per directory, the end marker.
  const maxOutputLength = listedBytes + (2 * expected.size + directories.size + 2) * BLOCK;

  let tar: Buffer;
  try {
    tar = gunzipSync(gzipped, { maxOutputLength });
  } catch (error) {
    throw new HostTarballError(
      `The host tarball is not gzip data within its listed size: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const entries: TarballEntry[] = [];
  const seen = new Set<string>();
  let offset = 0;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every(byte => byte === 0)) {
      const missing = [...expected.keys()].filter(path => !seen.has(path));
      if (missing.length > 0) throw new HostTarballError(`The host tarball is missing ${missing.join(', ')}`);
      return entries;
    }
    if (field(header, 257, 6) !== 'ustar' || !checksumMatches(header)) {
      throw new HostTarballError(`The host tarball has a damaged header at byte ${offset}`);
    }
    // The packer never needs the prefix field (its paths fit in 100 bytes), so one in use is not its output.
    if (field(header, 345, 155) !== '')
      throw new HostTarballError(`The host tarball uses a long path at byte ${offset}`);
    const path = safePath(field(header, 0, 100));
    const size = octal(header, 124, 12, 'size');
    const type = field(header, 156, 1);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new HostTarballError(`The host tarball ends inside ${path}`);
    if (seen.has(path)) throw new HostTarballError(`The host tarball holds ${path} twice`);
    seen.add(path);
    if (type === '0') {
      if (expected.get(path) !== size) {
        throw new HostTarballError(
          expected.has(path)
            ? `The host tarball holds ${path} at ${size} bytes, not the ${expected.get(path)} its manifest lists`
            : `The host tarball holds ${path}, which its manifest does not list`
        );
      }
      entries.push({ path, data: tar.subarray(dataStart, dataEnd) });
    } else if (type === '5') {
      if (size !== 0 || !directories.has(path)) {
        throw new HostTarballError(`The host tarball holds a directory ${path} that no listed file sits in`);
      }
    } else {
      throw new HostTarballError(`The host tarball holds ${path} as type ${JSON.stringify(type)}, not a file`);
    }
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
  }
  throw new HostTarballError('The host tarball has no end-of-archive marker');
}
