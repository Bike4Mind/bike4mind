import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { STUDIO_LOCAL_FILE_TYPES, isStudioLocalFileId, studioLocalFileMedia } from '@bike4mind/common';
import { assertScopeKey } from '../sessionScope';

/**
 * Media a production's local Direct steps generated, kept on this computer and never uploaded:
 * `<base>/<account scope>/<productionId>/<local file id>`, the id being the one the shot or timeline stores
 * (`local_<32 hex>.<ext>`, see studioComposition/timeline.ts). Served to the renderer only through
 * PRODUCTION_MEDIA_SCHEME (productionMediaProtocol.ts). Files are retained for the life of the production.
 */
export const PRODUCTION_MEDIA_SCHEME = 'b4m-production-media';
const HOST = 'media';

const PRODUCTION_ID = /^[a-f0-9]{24}$/;

// A local clip of a few seconds is far below this; it stops a runaway generator filling the disk.
const MAX_KEPT_BYTES = 500 * 1024 * 1024;

const EXTENSION_BY_MIME: Record<string, string> = Object.fromEntries(
  Object.entries(STUDIO_LOCAL_FILE_TYPES).map(([extension, mimeType]) => [mimeType, extension])
);

// An empty file beside a kept clip marks it as a stand-in (localGeneration/localContext.ts `keep`).
const STAND_IN_SUFFIX = '.standin';

/** The scenes the director wrote for this production (localGeneration/sceneAuthoring.ts). */
const SCENES_FILE = 'scenes.json';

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
    if (parsed.username || parsed.password || parsed.port) return null;
    const [, rawProductionId, rawFileId, ...extra] = parsed.pathname.split('/');
    if (!rawProductionId || !rawFileId || extra.length > 0) return null;
    const productionId = decodeURIComponent(rawProductionId);
    const fileId = decodeURIComponent(rawFileId);
    return valid(productionId, fileId) ? { productionId, fileId } : null;
  } catch {
    return null;
  }
}

const valid = (productionId: string, fileId?: string) =>
  PRODUCTION_ID.test(productionId) && (fileId === undefined || isStudioLocalFileId(fileId));

export type ProductionMediaForScope = (scope: string) => ProductionMediaStore;

export class ProductionMediaStore {
  constructor(
    private readonly baseDirectory: string,
    private readonly scope: string
  ) {
    assertScopeKey(scope);
  }

  url(productionId: string, fileId: string): string {
    return productionMediaUrl(productionId, fileId);
  }

  /** Copies a generated file into the production's folder; the source is left for its caller to remove. */
  async keep(
    productionId: string,
    sourcePath: string,
    mimeType: string,
    options?: { standIn?: boolean }
  ): Promise<string> {
    if (!valid(productionId)) throw new Error('the production id is not valid.');
    const extension = EXTENSION_BY_MIME[mimeType.split(';')[0].trim().toLowerCase()];
    if (!extension) throw new Error(`the local generator produced a ${mimeType} file, which cannot be kept.`);
    const info = await lstat(sourcePath);
    if (!info.isFile() || info.size < 1 || info.size > MAX_KEPT_BYTES) {
      throw new Error('the local generator produced no usable file.');
    }
    const directory = await this.directory(productionId, true);
    const fileId = `local_${randomBytes(16).toString('hex')}.${extension}`;
    await copyFile(sourcePath, join(directory, fileId), constants.COPYFILE_EXCL);
    if (options?.standIn) await writeFile(join(directory, `${fileId}${STAND_IN_SUFFIX}`), '', { flag: 'wx' });
    return fileId;
  }

  async isStandIn(productionId: string, fileId: string): Promise<boolean> {
    if (!valid(productionId, fileId)) return false;
    try {
      const marker = await lstat(join(await this.directory(productionId), `${fileId}${STAND_IN_SUFFIX}`));
      return marker.isFile() && (await this.locate(productionId, fileId)) !== null;
    } catch {
      return false;
    }
  }

  /** The kept file, or null when the id is malformed, the file is gone, or it resolves outside the folder. */
  async locate(productionId: string, fileId: string): Promise<LocatedProductionMedia | null> {
    if (!valid(productionId, fileId)) return null;
    const media = studioLocalFileMedia(fileId);
    if (!media) return null;
    try {
      const path = join(await this.directory(productionId), fileId);
      if ((await realpath(path)) !== path) return null;
      const info = await stat(path);
      if (!info.isFile()) return null;
      return { path, size: info.size, mimeType: media.mimeType };
    } catch {
      return null;
    }
  }

  /** The production's saved scenes as written, or null when there are none. */
  async readScenes(productionId: string): Promise<string | null> {
    if (!valid(productionId)) return null;
    try {
      const path = join(await this.directory(productionId), SCENES_FILE);
      return (await realpath(path)) === path ? await readFile(path, 'utf8') : null;
    } catch {
      return null;
    }
  }

  async writeScenes(productionId: string, text: string): Promise<void> {
    if (!valid(productionId)) throw new Error('the production id is not valid.');
    const path = join(await this.directory(productionId, true), SCENES_FILE);
    const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  }

  async removeProduction(productionId: string): Promise<void> {
    if (!valid(productionId)) return;
    try {
      await rm(await this.directory(productionId), { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private async directory(productionId: string, create = false): Promise<string> {
    const root = join(await realpath(dirname(this.baseDirectory)), basename(this.baseDirectory));
    const directory = join(root, this.scope, productionId);
    if (create) {
      for (const path of [root, join(root, this.scope), directory]) {
        await mkdir(path, { recursive: true });
        if ((await realpath(path)) !== path) throw new Error('The production media folder could not be verified.');
      }
    } else if ((await realpath(directory)) !== directory) {
      throw new Error('The production media folder could not be verified.');
    }
    return directory;
  }

  /** Copies kept files to another production (a variation copy); a file missing here is skipped. */
  async copy(fromProductionId: string, toProductionId: string, fileIds: readonly string[]): Promise<void> {
    if (!valid(fromProductionId) || !valid(toProductionId)) return;
    const local = fileIds.filter(isStudioLocalFileId);
    if (local.length === 0) return;
    const target = await this.directory(toProductionId, true);
    const scenes = await this.readScenes(fromProductionId);
    if (scenes !== null && (await this.readScenes(toProductionId)) === null) {
      await this.writeScenes(toProductionId, scenes);
    }
    await Promise.all(
      local.map(async fileId => {
        const source = await this.locate(fromProductionId, fileId);
        if (!source) return;
        try {
          await copyFile(source.path, join(target, fileId), constants.COPYFILE_EXCL);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        if (await this.isStandIn(fromProductionId, fileId)) {
          try {
            await writeFile(join(target, `${fileId}${STAND_IN_SUFFIX}`), '', { flag: 'wx' });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          }
        }
      })
    );
  }
}
