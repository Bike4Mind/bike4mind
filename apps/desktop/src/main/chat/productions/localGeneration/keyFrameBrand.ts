import { createWriteStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FileResponse, StudioBrandKit } from '@bike4mind/common';
import { readProjectImage } from '../projectImage';
import { scanProjectFolderCached, type ProjectScan } from '../projectScan';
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
  getFile(
    fileId: string
  ): Promise<Pick<FileResponse, 'download_url' | 'mime_type' | 'file_size'> & { file_name?: string }>;
  openDownload(url: string, signal: AbortSignal): Promise<{ stream: Readable; contentType: string }>;
  /** The production's linked project folder; what the brand kit lacks is read from it on disk. */
  getLinkedFolder?(productionId: string): string | null;
  /** PNG stills of the linked folder's static page, best first. */
  capture?(page: { folder: string; pagePath: string }): Promise<Buffer[]>;
  /** Says why a brand image was left off; never given the download URL. */
  warn?: (message: string) => void;
}

type Downloaded = { path: string; label?: string } | { pending: true } | undefined;

interface Screen {
  path: string;
  /** Words saying what it shows, matched against each shot (screenChoice.ts). */
  label?: string;
}

const screenFields = (screens: readonly Screen[]): Pick<KeyFrameBrand, 'screenPaths' | 'screenLabels'> => ({
  ...(screens.length > 0 && { screenPaths: screens.map(screen => screen.path) }),
  ...(screens.some(screen => screen.label) && { screenLabels: screens.map(screen => screen.label) }),
});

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
    return { path, ...(file.file_name && { label: file.file_name }) };
  } catch (error) {
    signal.throwIfAborted();
    return skip(withoutUrls(error instanceof Error ? error.message : String(error)));
  }
}

type BrandField = 'colors' | 'fontFamily' | 'logoPath' | 'screenPaths';

/** The `lacking` fields read from the linked folder on disk. Nothing is uploaded, and a failure only leaves a field out. */
async function projectBrand(
  deps: KeyFrameBrandDeps,
  productionId: string,
  lacking: ReadonlySet<BrandField>,
  workDir: string,
  signal: AbortSignal
): Promise<Partial<KeyFrameBrand>> {
  if (lacking.size === 0) return {};
  const attempt = async <T>(what: string, work: () => Promise<T>): Promise<T | undefined> => {
    signal.throwIfAborted();
    try {
      return await work();
    } catch (error) {
      signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      deps.warn?.(`[studio] could not read the linked project's ${what} for a local scene: ${reason}`);
      return undefined;
    }
  };
  const save = async (name: string, bytes: Buffer): Promise<string> => {
    await mkdir(workDir, { recursive: true });
    const path = join(workDir, name);
    await writeFile(path, bytes, { flag: 'wx' });
    return path;
  };
  const copy = (scan: ProjectScan, source: string, name: string, what: string) =>
    attempt(what, async () => {
      const { bytes, mime } = await readProjectImage(scan.folder, source, what);
      return save(`${name}${SCREEN_EXTENSION[mime]}`, bytes);
    });
  const readScreens = async (
    scan: ProjectScan
  ): Promise<Pick<KeyFrameBrand, 'screenPaths' | 'screenLabels' | 'screensArePage'>> => {
    const { pagePath } = scan;
    const { capture } = deps;
    const screens: Screen[] = [];
    if (pagePath && capture) {
      const stills = await attempt('page', () => capture({ folder: scan.folder, pagePath }));
      for (const [index, png] of (stills ?? []).slice(0, MAX_SCREENS).entries()) {
        const path = await attempt('page', () => save(`project-page-${index + 1}.png`, png));
        if (path) screens.push({ path });
      }
    }
    if (screens.length > 0) return { ...screenFields(screens), screensArePage: true };
    for (const [index, source] of (scan.screenPaths ?? []).slice(0, MAX_SCREENS).entries()) {
      const path = await copy(scan, source, `project-screen-${index + 1}`, 'screenshot');
      if (path) screens.push({ path, label: `${basename(source)} ${scan.screenAlts?.[source] ?? ''}`.trim() });
    }
    return screenFields(screens);
  };

  const scan = await attempt('folder', async () => {
    const folder = deps.getLinkedFolder?.(productionId);
    return folder ? scanProjectFolderCached(folder) : undefined;
  });
  if (!scan) return {};
  const logoPath =
    lacking.has('logoPath') && scan.logoPath ? await copy(scan, scan.logoPath, 'project-logo', 'logo') : undefined;
  const screens = lacking.has('screenPaths') ? await readScreens(scan) : {};
  return {
    ...(lacking.has('colors') && { colors: scan.colors }),
    ...(lacking.has('fontFamily') && scan.fontFamily && { fontFamily: scan.fontFamily }),
    ...(logoPath && { logoPath }),
    ...screens,
  };
}

/**
 * The brand kit's colours and font, plus the logo and product images (the user's own, or a project import's
 * screenshots) downloaded into `workDir`; one that fails is left off. Fields the kit does not set come from the
 * production's linked project folder. Nothing is uploaded.
 */
export function createKeyFrameBrandSource(deps: KeyFrameBrandDeps): KeyFrameBrandSource {
  return async (productionId, workDir, signal) => {
    const kit = await deps.getBrandKit(productionId);
    const brand: KeyFrameBrand = { colors: kit.colors, ...(kit.fontFamily && { fontFamily: kit.fontFamily }) };
    let pending = false;
    const landed = (result: Downloaded): Screen | undefined => {
      if (result && 'pending' in result) pending = true;
      return result && 'path' in result ? result : undefined;
    };
    const logoPath = kit.logoFileId
      ? landed(
          await download(
            deps,
            kit.logoFileId,
            { workDir, name: 'brand-logo', extensions: LOGO_EXTENSION, maxBytes: MAX_LOGO_BYTES },
            signal
          )
        )?.path
      : undefined;
    // A project import also lists its logo among the product images; it is not a screen.
    const screenIds = [...new Set(kit.productFileIds ?? [])].filter(id => id !== kit.logoFileId).slice(0, MAX_SCREENS);
    const screens: Screen[] = [];
    for (const [index, id] of screenIds.entries()) {
      const screen = landed(
        await download(
          deps,
          id,
          { workDir, name: `brand-screen-${index + 1}`, extensions: SCREEN_EXTENSION, maxBytes: MAX_SCREEN_BYTES },
          signal
        )
      );
      if (screen) screens.push(screen);
    }
    const lacking = new Set<BrandField>();
    if (!kit.colors.length) lacking.add('colors');
    if (!kit.fontFamily) lacking.add('fontFamily');
    if (!kit.logoFileId) lacking.add('logoPath');
    if (!screenIds.length) lacking.add('screenPaths');
    return {
      ...brand,
      ...(await projectBrand(deps, productionId, lacking, workDir, signal)),
      ...(logoPath && { logoPath }),
      ...screenFields(screens),
      ...(pending ? { pending: true } : {}),
    };
  };
}
