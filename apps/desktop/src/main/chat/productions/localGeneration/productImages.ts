import { randomBytes } from 'node:crypto';
import { readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MediaApiClient } from '../../media/MediaApiClient';

/**
 * The production's product images in Files, copied to this computer so a scene can show them. They are only ever
 * downloaded; a scene names one by the path given here, as it names a project file by its own.
 */

const FOLDER = 'product-images/';
const IMAGE_PATH = /^product-images\/((?:logo-)?([a-f0-9]{24}))\.(?:png|jpg|webp|svg)$/;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES = 24;
const EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
};

export interface ProductImageRef {
  fileId: string;
  name: string;
  logo?: boolean;
}

export interface ProductImages {
  /** `missing` says which could not be copied here and why. */
  list(): Promise<{ items: { path: string; name: string }[]; missing: string[] }>;
  /** Saved scenes may still render their local copies after an image is detached. */
  locate(path: string, source?: 'attached' | 'saved'): Promise<string | null>;
}

export const isProductImagePath = (path: string): boolean => path.startsWith(FOLDER);

export function createProductImages(
  refs: readonly ProductImageRef[],
  files: Pick<MediaApiClient, 'getFile' | 'fetchGenerated'>,
  directory: () => Promise<string>
): ProductImages {
  const wanted = new Map<string, ProductImageRef>();
  for (const ref of refs) if (!wanted.has(ref.fileId) && wanted.size < MAX_IMAGES) wanted.set(ref.fileId, ref);
  const stemOf = ({ fileId, logo }: ProductImageRef) => `${logo ? 'logo-' : ''}${fileId}`;

  async function copy(ref: ProductImageRef): Promise<string> {
    const dir = await directory();
    const stem = stemOf(ref);
    const kept = (await readdir(dir)).find(name => IMAGE_PATH.exec(`${FOLDER}${name}`)?.[1] === stem);
    if (kept) return kept;
    const file = await files.getFile(ref.fileId);
    const extension = EXTENSIONS[file.mime_type];
    if (!extension) throw new Error('it is not a PNG, JPEG, WebP or SVG image');
    if (file.moderation_status === 'blocked') throw new Error('it was blocked');
    if (file.file_size > MAX_BYTES) throw new Error('it is over 20 MB');
    if (!file.download_url) throw new Error('it is still being checked after its upload; try again shortly');
    const { bytes } = await files.fetchGenerated(file.download_url, 'Downloading a product image');
    if (!bytes.length || bytes.length > MAX_BYTES) throw new Error('it is empty or over 20 MB');
    const name = `${stem}${extension}`;
    const temporary = join(dir, `${name}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      await rename(temporary, join(dir, name));
    } finally {
      await rm(temporary, { force: true });
    }
    return name;
  }

  const copying = new Map<string, Promise<string>>();
  const local = (ref: ProductImageRef): Promise<string> => {
    const running = copying.get(ref.fileId);
    if (running) return running;
    const started = copy(ref);
    copying.set(ref.fileId, started);
    started.catch(() => copying.delete(ref.fileId));
    return started;
  };

  return {
    async list() {
      const items: { path: string; name: string }[] = [];
      const missing: string[] = [];
      await Promise.all(
        [...wanted.values()].map(async ref => {
          try {
            items.push({ path: `${FOLDER}${await local(ref)}`, name: ref.name });
          } catch (error) {
            missing.push(`${ref.name}: ${error instanceof Error ? error.message : String(error)}`);
          }
        })
      );
      const order = [...wanted.values()].map(ref => ref.name);
      return { items: items.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name)), missing };
    },

    async locate(path, source = 'attached') {
      const match = IMAGE_PATH.exec(path);
      if (!match) return null;
      const name = path.slice(FOLDER.length);
      const ref = wanted.get(match[2]!);
      if (ref && stemOf(ref) === match[1]) {
        return (await local(ref)) === name ? join(await directory(), name) : null;
      }
      if (source !== 'saved') return null;
      const dir = await directory();
      return (await readdir(dir)).includes(name) ? join(dir, name) : null;
    },
  };
}
