import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { STUDIO_LOCAL_FILE_TYPES, isStudioLocalFileId, studioLocalFileMedia } from '@bike4mind/common';

/**
 * Media a production's local Direct steps generated, kept on this computer and never uploaded:
 * `<base>/<productionId>/<local file id>`, the id being the one the shot or timeline stores
 * (`local_<32 hex>.<ext>`, see studioComposition/timeline.ts). Served to the renderer only through
 * PRODUCTION_MEDIA_SCHEME (productionMediaProtocol.ts). Nothing scans the base folder: a production's
 * folder is read only when that production is saved (prune) or deleted.
 */
export const PRODUCTION_MEDIA_SCHEME = 'b4m-production-media';
const HOST = 'media';

const PRODUCTION_ID = /^[a-f0-9]{24}$/;

// A local clip of a few seconds is far below this; it stops a runaway generator filling the disk.
const MAX_KEPT_BYTES = 500 * 1024 * 1024;

/** ms. A file kept this recently may belong to a step whose save has not landed yet, so prune leaves it. */
export const PRUNE_GRACE_MS = 10 * 60 * 1000;

const EXTENSION_BY_MIME: Record<string, string> = Object.fromEntries(
  Object.entries(STUDIO_LOCAL_FILE_TYPES).map(([extension, mimeType]) => [mimeType, extension])
);

export interface LocatedProductionMedia {
  path: string;
  size: number;
  mimeType: string;
}

export function productionMediaUrl(productionId: string, fileId: string): string {
  return `${PRODUCTION_MEDIA_SCHEME}://${HOST}/${productionId}/${fileId}`;
}

export function parseProductionMediaUrl(url: string): { productionId: string; fileId: string } | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== `${PRODUCTION_MEDIA_SCHEME}:` || parsed.hostname !== HOST) return null;
    if (parsed.search || parsed.hash) return null;
    const segments = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (segments.length !== 2) return null;
    return { productionId: segments[0], fileId: segments[1] };
  } catch {
    return null;
  }
}

const valid = (productionId: string, fileId?: string) =>
  PRODUCTION_ID.test(productionId) && (fileId === undefined || isStudioLocalFileId(fileId));

export class ProductionMediaStore {
  constructor(
    private readonly baseDirectory: string,
    private readonly options: { pruneGraceMs?: number; now?: () => number } = {}
  ) {}

  url(productionId: string, fileId: string): string {
    return productionMediaUrl(productionId, fileId);
  }

  /** Copies a generated file into the production's folder; the source is left for its caller to remove. */
  async keep(productionId: string, sourcePath: string, mimeType: string): Promise<string> {
    if (!valid(productionId)) throw new Error('the production id is not valid.');
    const extension = EXTENSION_BY_MIME[mimeType.split(';')[0].trim().toLowerCase()];
    if (!extension) throw new Error(`the local generator produced a ${mimeType} file, which cannot be kept.`);
    const info = await lstat(sourcePath);
    if (!info.isFile() || info.size < 1 || info.size > MAX_KEPT_BYTES) {
      throw new Error('the local generator produced no usable file.');
    }
    const directory = join(this.baseDirectory, productionId);
    await mkdir(directory, { recursive: true });
    const fileId = `local_${randomBytes(16).toString('hex')}.${extension}`;
    await copyFile(sourcePath, join(directory, fileId), constants.COPYFILE_EXCL);
    return fileId;
  }

  /** The kept file, or null when the id is malformed, the file is gone, or it resolves outside the folder. */
  async locate(productionId: string, fileId: string): Promise<LocatedProductionMedia | null> {
    if (!valid(productionId, fileId)) return null;
    const media = studioLocalFileMedia(fileId);
    if (!media) return null;
    try {
      const [resolved, root] = await Promise.all([
        realpath(join(this.baseDirectory, productionId, fileId)),
        realpath(this.baseDirectory),
      ]);
      // A link swapped in for the file or its folder is refused rather than followed.
      if (resolved !== join(root, productionId, fileId)) return null;
      const info = await stat(resolved);
      if (!info.isFile()) return null;
      return { path: resolved, size: info.size, mimeType: media.mimeType };
    } catch {
      return null;
    }
  }

  async removeProduction(productionId: string): Promise<void> {
    if (!valid(productionId)) return;
    await rm(join(this.baseDirectory, productionId), { recursive: true, force: true });
  }

  /** Removes the production's kept files that `referenced` no longer names, past the grace period. */
  async prune(productionId: string, referenced: Iterable<string>): Promise<void> {
    if (!valid(productionId)) return;
    const directory = join(this.baseDirectory, productionId);
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return;
    }
    const keep = new Set(referenced);
    const now = (this.options.now ?? Date.now)();
    const grace = this.options.pruneGraceMs ?? PRUNE_GRACE_MS;
    await Promise.all(
      names
        .filter(name => isStudioLocalFileId(name) && !keep.has(name))
        .map(async name => {
          const path = join(directory, name);
          const info = await lstat(path).catch(() => null);
          if (!info || now - info.mtimeMs < grace) return;
          await rm(path, { force: true });
        })
    );
  }

  /** Copies kept files to another production (a variation copy); a file missing here is skipped. */
  async copy(fromProductionId: string, toProductionId: string, fileIds: readonly string[]): Promise<void> {
    if (!valid(fromProductionId) || !valid(toProductionId)) return;
    const local = fileIds.filter(isStudioLocalFileId);
    if (local.length === 0) return;
    const target = join(this.baseDirectory, toProductionId);
    await mkdir(target, { recursive: true });
    await Promise.all(
      local.map(async fileId => {
        const source = await this.locate(fromProductionId, fileId);
        if (source) await copyFile(source.path, join(target, fileId)).catch(() => undefined);
      })
    );
  }
}
