import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FileResponse, StudioBrandKit } from '@bike4mind/common';
import type { KeyFrameBrand, KeyFrameBrandSource } from './renderedFrameGenerator';

/** bytes. A logo is a small image; anything bigger is left off the frame. */
const MAX_LOGO_BYTES = 10 * 1024 * 1024;
/** bytes. A product screenshot; the same cap as a picked upload. */
const MAX_SCREEN_BYTES = 20 * 1024 * 1024;
/** Screens downloaded per production; more would only repeat across a short cut. */
const MAX_SCREENS = 6;

/** Errors the stream once more than `max` bytes pass, whatever size the file declared. */
const byteLimit = (max: number) => {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      callback(seen > max ? new Error('The brand image is larger than the limit.') : null, chunk);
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

const SCREEN_EXTENSION: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

export interface KeyFrameBrandDeps {
  getBrandKit(productionId: string): Promise<StudioBrandKit>;
  getFile(fileId: string): Promise<Pick<FileResponse, 'download_url' | 'mime_type' | 'file_size'>>;
  openDownload(url: string, signal: AbortSignal): Promise<{ stream: Readable; contentType: string }>;
  /** Says why a brand image was left off; never given the download URL. */
  warn?: (message: string) => void;
}

type Downloaded = { path: string } | { pending: true } | undefined;

const withoutUrls = (text: string) => text.replace(/\b(?:https?|b4m-media):\/\/\S+/gi, '<url>');

/**
 * Downloads one Files image into `workDir/<name><ext>`. `pending` when Files does not serve it yet (a file is held
 * until its upload is confirmed and scanned), undefined when it is not a usable image or fails.
 */
async function download(
  deps: KeyFrameBrandDeps,
  fileId: string,
  target: { workDir: string; name: string; extensions: Record<string, string>; maxBytes: number },
  signal: AbortSignal
): Promise<Downloaded> {
  const skip = (reason: string): undefined => {
    deps.warn?.(`[studio] brand image ${fileId} left off the local scene: ${reason}`);
    return undefined;
  };
  signal.throwIfAborted();
  try {
    const file = await deps.getFile(fileId);
    const extension = target.extensions[file.mime_type];
    if (!extension) return skip(`${file.mime_type || 'an unknown type'} is not a supported image`);
    if (file.file_size > target.maxBytes) return skip(`${file.file_size} bytes is over the ${target.maxBytes} cap`);
    if (!file.download_url) {
      deps.warn?.(`[studio] brand image ${fileId} is not downloadable yet (upload or scan still pending)`);
      return { pending: true };
    }
    const opened = await deps.openDownload(file.download_url, signal);
    await mkdir(target.workDir, { recursive: true });
    const path = join(target.workDir, `${target.name}${extension}`);
    await pipeline(opened.stream, byteLimit(target.maxBytes), createWriteStream(path, { flags: 'wx' }), { signal });
    return { path };
  } catch (error) {
    signal.throwIfAborted();
    return skip(withoutUrls(error instanceof Error ? error.message : String(error)));
  }
}

/**
 * The brand kit's colours and font, plus the logo and product images (the user's own, or a project import's
 * screenshots) downloaded into `workDir`; one that fails is left off. Nothing is uploaded.
 */
export function createKeyFrameBrandSource(deps: KeyFrameBrandDeps): KeyFrameBrandSource {
  return async (productionId, workDir, signal) => {
    const kit = await deps.getBrandKit(productionId);
    const brand: KeyFrameBrand = { colors: kit.colors, ...(kit.fontFamily && { fontFamily: kit.fontFamily }) };
    let pending = false;
    const pathOf = (result: Downloaded): string | undefined => {
      if (result && 'pending' in result) pending = true;
      return result && 'path' in result ? result.path : undefined;
    };
    const logoPath = kit.logoFileId
      ? pathOf(
          await download(
            deps,
            kit.logoFileId,
            { workDir, name: 'brand-logo', extensions: LOGO_EXTENSION, maxBytes: MAX_LOGO_BYTES },
            signal
          )
        )
      : undefined;
    // A project import also lists its logo among the product images; it is not a screen.
    const screenIds = [...new Set(kit.productFileIds ?? [])].filter(id => id !== kit.logoFileId).slice(0, MAX_SCREENS);
    const screenPaths: string[] = [];
    for (const [index, id] of screenIds.entries()) {
      const path = pathOf(
        await download(
          deps,
          id,
          { workDir, name: `brand-screen-${index + 1}`, extensions: SCREEN_EXTENSION, maxBytes: MAX_SCREEN_BYTES },
          signal
        )
      );
      if (path) screenPaths.push(path);
    }
    return {
      ...brand,
      ...(logoPath && { logoPath }),
      ...(screenPaths.length && { screenPaths }),
      ...(pending ? { pending: true } : {}),
    };
  };
}
