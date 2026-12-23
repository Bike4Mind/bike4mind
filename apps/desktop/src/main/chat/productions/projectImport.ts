import { realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  STUDIO_COMPOSITION_LIMITS,
  type StudioBrandKit,
  type StudioCompositionResponse,
  type StudioOutputAspectRatio,
} from '@bike4mind/common';
import type { ProductionProjectImport, ProductionProjectScan } from '@shared/productions';
import { MediaApiClient } from '../media/MediaApiClient';
import { readRegularFile, sniffImageMime } from '../media/uploadPickedImage';
import { getLinkedFolder } from './linkedFolder';
import { getProjectRefs, setProjectRefs, type ProjectRefs } from './projectRefs';
import { isInsideFolder, scanProjectFolderCached, type ProjectScan } from './projectScan';
import type { ProductionsClient } from './ProductionsClient';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export function toScanView(scan: ProjectScan): ProductionProjectScan {
  return {
    ...(scan.name ? { name: scan.name } : {}),
    ...(scan.tagline ? { tagline: scan.tagline } : {}),
    ...(scan.summary ? { summary: scan.summary } : {}),
    copy: scan.copy,
    colors: [...new Set(scan.colors.map(color => color.toUpperCase()))],
    ...(scan.fontFamily ? { fontFamily: scan.fontFamily } : {}),
    ...(scan.logoPath ? { logoName: basename(scan.logoPath) } : {}),
    hasPage: !!scan.pagePath,
    ...(scan.screenPaths?.length ? { screenNames: scan.screenPaths.map(path => basename(path)) } : {}),
  };
}

/** The scan of the production's linked folder, from the scanner's cache; null when no folder is linked. */
export async function projectScanFor(productionId: string): Promise<ProductionProjectScan | null> {
  const folder = getLinkedFolder(productionId);
  return folder ? toScanView(await scanProjectFolderCached(folder)) : null;
}

/** What this import uploaded; null where it uploaded nothing, so the earlier import's refs may carry forward. */
export interface FreshRefs {
  screens: string[] | null;
  logo: string | null;
}

/** This import's uploads, plus an earlier import's only while the kit still holds them: the user may have removed them. */
export function carriedRefs(kit: StudioBrandKit, previous: ProjectRefs, fresh: FreshRefs): ProjectRefs {
  const held = new Set(kit.productFileIds);
  return {
    screens: fresh.screens ?? previous.screens.filter(id => held.has(id)),
    logo: fresh.logo ?? (previous.logo && held.has(previous.logo) ? previous.logo : null),
  };
}

/**
 * The brand kit with the project's references in front of `productFileIds`: screenshots best first, then the logo,
 * then the user's own product images. References from an earlier import are replaced, never stacked. The user's own
 * images are never pushed out: project references only fill the room left under the limit.
 */
export function withProjectReferences(
  kit: StudioBrandKit,
  previous: ProjectRefs,
  fresh: FreshRefs,
  theme: { colors: string[]; fontFamily?: string }
): StudioBrandKit {
  const next = carriedRefs(kit, previous, fresh);
  const own = [...next.screens, ...(next.logo ? [next.logo] : [])];
  const stale = new Set([...previous.screens, ...(previous.logo ? [previous.logo] : []), ...own]);
  const userImages = kit.productFileIds.filter(id => !stale.has(id));
  const room = Math.max(0, STUDIO_COMPOSITION_LIMITS.brandProductFilesMax - userImages.length);
  const productFileIds = [...own.slice(0, room), ...userImages].slice(
    0,
    STUDIO_COMPOSITION_LIMITS.brandProductFilesMax
  );
  const { fontFamily: _font, logoFileId: _logo, ...base } = kit;
  const fontFamily = theme.fontFamily ?? kit.fontFamily;
  // Only a logo uploaded now replaces the kit's: one the user picked since an earlier import stays.
  const logoFileId = fresh.logo ?? kit.logoFileId;
  return {
    ...base,
    colors: theme.colors.length ? theme.colors.map(color => color.toUpperCase()) : kit.colors,
    productFileIds,
    ...(logoFileId ? { logoFileId } : {}),
    ...(fontFamily ? { fontFamily } : {}),
  };
}

/** Reads a folder image only if it still resolves inside the folder; O_NOFOLLOW refuses a symlink swapped in since. */
async function readProjectImage(
  folder: string,
  imagePath: string,
  what: string
): Promise<{ path: string; bytes: Buffer; mime: 'image/png' | 'image/jpeg' | 'image/webp' }> {
  const root = await realpath(folder);
  const path = await realpath(imagePath);
  if (!isInsideFolder(root, path)) throw new Error(`the ${what} is outside the linked folder.`);
  const bytes = await readRegularFile(path, MAX_IMAGE_BYTES, {
    tooBig: `the ${what} is empty or over 20 MB.`,
    changed: `the ${what} changed while it was read.`,
  });
  const mime = sniffImageMime(bytes);
  if (!mime) throw new Error(`the ${what} is not a PNG, JPEG or WebP image.`);
  return { path, bytes, mime };
}

export async function uploadProjectLogo(folder: string, logoPath: string, files: MediaApiClient): Promise<string> {
  const { path, bytes, mime } = await readProjectImage(folder, logoPath, 'logo');
  return (await files.uploadFile(basename(path), mime, bytes)).id;
}

/** The project's own screenshot files as images, for a folder with no static page to capture; unusable ones are left out. */
export async function readProjectScreens(folder: string, screenPaths: readonly string[]): Promise<Buffer[]> {
  const screens: Buffer[] = [];
  for (const screenPath of screenPaths) {
    const read = await readProjectImage(folder, screenPath, 'screenshot').catch(() => null);
    if (read) screens.push(read.bytes);
  }
  return screens;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface ImportDeps {
  api: ConstructorParameters<typeof MediaApiClient>[0];
  productions: Pick<ProductionsClient, 'get' | 'update'>;
  capture: (options: { folder: string; pagePath: string; aspectRatio: StudioOutputAspectRatio }) => Promise<Buffer[]>;
  stillCurrent: () => boolean;
}

/** Uploads what the reviewed import asks for and saves it into the brand kit. */
export async function importProject(
  request: ProductionProjectImport,
  deps: ImportDeps
): Promise<{ composition: StudioCompositionResponse; refs: ProjectRefs; skipped: string[] }> {
  const folder = getLinkedFolder(request.id);
  if (!folder) throw new Error('Link a project folder first.');
  const scan = await scanProjectFolderCached(folder);
  const files = new MediaApiClient(deps.api);
  const assertCurrent = () => {
    if (!deps.stillCurrent()) throw new Error('Account changed.');
  };
  const skipped: string[] = [];
  const previous = getProjectRefs(request.id);

  let screens: string[] | null = null;
  let unfit = 0;
  if (request.screenshots) {
    const pagePath = scan.pagePath;
    if (!pagePath && !scan.screenPaths?.length) {
      skipped.push('Screenshots: the folder has no static page to load and no screenshot images.');
    } else {
      try {
        const composition = await deps.productions.get(request.id);
        const aspectRatio = composition.timeline.outputs[0]?.aspectRatio ?? '16:9';
        const stills = pagePath
          ? await deps.capture({ folder: scan.folder, pagePath, aspectRatio })
          : await readProjectScreens(scan.folder, scan.screenPaths ?? []);
        // Upload only what fits beside the user's own images, so nothing is left orphaned in their Files.
        const earlier = new Set([...previous.screens, ...(previous.logo ? [previous.logo] : [])]);
        const userCount = composition.brandKit.productFileIds.filter(id => !earlier.has(id)).length;
        const fitting = stills.slice(0, Math.max(0, STUDIO_COMPOSITION_LIMITS.brandProductFilesMax - userCount));
        unfit = stills.length - fitting.length;
        const uploaded: string[] = [];
        for (const [index, png] of fitting.entries()) {
          assertCurrent();
          if (png.length > MAX_IMAGE_BYTES) continue;
          const mime = sniffImageMime(png) ?? 'image/png';
          const extension = mime === 'image/jpeg' ? 'jpg' : mime.slice('image/'.length);
          uploaded.push((await files.uploadFile(`project-screen-${index + 1}.${extension}`, mime, png)).id);
        }
        if (uploaded.length || unfit) screens = uploaded;
        else skipped.push('Screenshots: the page rendered nothing to capture.');
      } catch (error) {
        skipped.push(`Screenshots: ${message(error)}`);
      }
    }
  }

  let logo: string | null = null;
  if (request.logo) {
    if (!scan.logoPath) {
      skipped.push('Logo: the folder has no PNG, JPEG or WebP logo.');
    } else {
      try {
        assertCurrent();
        logo = await uploadProjectLogo(scan.folder, scan.logoPath, files);
      } catch (error) {
        skipped.push(`Logo: ${message(error)}`);
      }
    }
  }

  assertCurrent();
  // Re-read first: PATCH replaces the whole brand kit, so it must be built from the newest one.
  const current = await deps.productions.get(request.id);
  const fresh: FreshRefs = { screens, logo };
  const brandKit = withProjectReferences(current.brandKit, previous, fresh, {
    colors: request.colors,
    ...(request.fontFamily ? { fontFamily: request.fontFamily } : {}),
  });
  const landed = new Set(brandKit.productFileIds);
  const next = carriedRefs(current.brandKit, previous, fresh);
  const refs: ProjectRefs = { screens: next.screens.filter(id => landed.has(id)), logo: next.logo };
  const left = unfit + (screens ?? []).filter(id => !landed.has(id)).length;
  if (left > 0) {
    skipped.push(
      `Screenshots: ${left} not added; the brand kit holds ${STUDIO_COMPOSITION_LIMITS.brandProductFilesMax} ` +
        'product images and your own images were kept. Remove some to make room, then import again.'
    );
  }
  const composition = await deps.productions.update(request.id, { brandKit }, 'Saving the brand kit');
  try {
    setProjectRefs(request.id, refs);
  } catch (error) {
    skipped.push(
      `Project references: not saved on this computer (${message(error)}); a later import adds to these images ` +
        'instead of replacing them.'
    );
  }
  return { composition, refs, skipped };
}
