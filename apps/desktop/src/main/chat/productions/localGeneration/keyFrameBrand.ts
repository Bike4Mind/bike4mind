import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FileResponse, StudioBrandKit } from '@bike4mind/common';
import type { KeyFrameBrand, KeyFrameBrandSource } from './renderedFrameGenerator';

/** bytes. A logo is a small image; anything bigger is left off the frame. */
const MAX_LOGO_BYTES = 10 * 1024 * 1024;

/** Errors the stream once more than `max` bytes pass, whatever size the file declared. */
const byteLimit = (max: number) => {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      callback(seen > max ? new Error('The brand logo is larger than the limit.') : null, chunk);
    },
  });
};

const LOGO_EXTENSION: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
};

export interface KeyFrameBrandDeps {
  getBrandKit(productionId: string): Promise<StudioBrandKit>;
  getFile(fileId: string): Promise<Pick<FileResponse, 'download_url' | 'mime_type' | 'file_size'>>;
  openDownload(url: string, signal: AbortSignal): Promise<{ stream: Readable; contentType: string }>;
}

/** The brand kit's colours and font, and the logo downloaded into `workDir`; a logo that fails is left off. */
export function createKeyFrameBrandSource(deps: KeyFrameBrandDeps): KeyFrameBrandSource {
  return async (productionId, workDir, signal) => {
    const kit = await deps.getBrandKit(productionId);
    const brand: KeyFrameBrand = { colors: kit.colors, ...(kit.fontFamily && { fontFamily: kit.fontFamily }) };
    if (!kit.logoFileId) return brand;
    try {
      const file = await deps.getFile(kit.logoFileId);
      const extension = LOGO_EXTENSION[file.mime_type];
      if (!file.download_url || !extension || file.file_size > MAX_LOGO_BYTES) return brand;
      const opened = await deps.openDownload(file.download_url, signal);
      await mkdir(workDir, { recursive: true });
      const logoPath = join(workDir, `brand-logo${extension}`);
      await pipeline(opened.stream, byteLimit(MAX_LOGO_BYTES), createWriteStream(logoPath), { signal });
      return { ...brand, logoPath };
    } catch {
      signal.throwIfAborted();
      return brand;
    }
  };
}
