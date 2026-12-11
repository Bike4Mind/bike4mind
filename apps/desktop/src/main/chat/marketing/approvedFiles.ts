import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { StudioCompositionResponse, StudioSocialCopy } from '@bike4mind/common';
import type { FilesApiClient } from '../files/FilesApiClient';
import type { MediaApiClient } from '../media/MediaApiClient';

/** The folder under Downloads every approved draft is saved into. */
export const APPROVED_FOLDER_NAME = 'Bike4Mind Productions';

const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const MAX_POSTER_BYTES = 20 * 1024 * 1024;
const MAX_SLUG_CHARS = 60;
const MAX_FOLDER_SUFFIX = 100;
const ACTION = 'Saving the approved draft';

export type ApprovedFileSources = {
  files: Pick<FilesApiClient, 'get'>;
  media: Pick<MediaApiClient, 'openVideoDownload'>;
};

type FileKind = {
  label: string;
  maxBytes: number;
  types: readonly { mime: string; extension: string; magic: (bytes: Buffer) => boolean }[];
};

const isMp4 = (bytes: Buffer): boolean => bytes.length >= 8 && bytes.subarray(4, 8).toString('latin1') === 'ftyp';
const isJpeg = (bytes: Buffer): boolean =>
  bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isPng = (bytes: Buffer): boolean => bytes.subarray(0, 8).equals(PNG_SIGNATURE);

const VIDEO: FileKind = {
  label: 'video',
  maxBytes: MAX_VIDEO_BYTES,
  types: [{ mime: 'video/mp4', extension: 'mp4', magic: isMp4 }],
};
const STILL_TYPES: FileKind['types'] = [
  { mime: 'image/jpeg', extension: 'jpg', magic: isJpeg },
  { mime: 'image/png', extension: 'png', magic: isPng },
];
const POSTER: FileKind = { label: 'poster', maxBytes: MAX_POSTER_BYTES, types: STILL_TYPES };
const IMAGE: FileKind = { label: 'image', maxBytes: MAX_POSTER_BYTES, types: STILL_TYPES };

/** `title` as a folder name: lowercase a-z, 0-9 and single dashes only, never empty. */
export function folderSlug(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_CHARS)
    .replace(/-+$/, '');
  return slug || 'production';
}

/** A new folder `<parent>/<name>`, or `<name>-2`, `-3`...: an existing folder is never reused or overwritten. */
async function freshFolder(parent: string, name: string): Promise<string> {
  await mkdir(parent, { recursive: true });
  for (let attempt = 1; attempt <= MAX_FOLDER_SUFFIX; attempt++) {
    const folder = join(parent, attempt === 1 ? name : `${name}-${attempt}`);
    try {
      await mkdir(folder);
      return folder;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
  }
  throw new Error(`Too many folders named ${name} already exist in ${parent}.`);
}

async function readCapped(stream: Readable, maxBytes: number, label: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += bytes.length;
    if (total > maxBytes) {
      stream.destroy();
      throw new Error(`The ${label} is larger than ${Math.round(maxBytes / (1024 * 1024))} MB.`);
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

/** Downloads one file, refusing anything that is not `kind` by its declared type and by its first bytes. */
async function download(
  sources: ApprovedFileSources,
  fileId: string,
  kind: FileKind
): Promise<{ bytes: Buffer; extension: string }> {
  const file = await sources.files.get(fileId, ACTION);
  const type = kind.types.find(candidate => candidate.mime === file.mime_type.toLowerCase());
  if (!type) {
    const article = /^[aeiou]/.test(kind.label) ? 'an' : 'a';
    throw new Error(`The ${kind.label} is ${file.mime_type}, not ${article} ${kind.label} file.`);
  }
  if (file.moderation_status !== 'clean' || !file.download_url) {
    throw new Error(`The ${kind.label} is not ready to download yet.`);
  }
  if (file.file_size > kind.maxBytes) throw new Error(`The ${kind.label} is too large to save.`);
  const opened = await sources.media.openVideoDownload(file.download_url, AbortSignal.timeout(5 * 60_000));
  const bytes = await readCapped(opened.stream, kind.maxBytes, kind.label);
  if (!type.magic(bytes)) throw new Error(`The downloaded ${kind.label} is not a valid ${type.extension} file.`);
  return { bytes, extension: type.extension };
}

const CAPTION_LABELS: readonly [keyof StudioSocialCopy, string][] = [
  ['x', 'X'],
  ['linkedin', 'LinkedIn'],
  ['instagram', 'Instagram'],
  ['tiktok', 'TikTok'],
];

export function captionsText(copy: StudioSocialCopy | undefined): string {
  return CAPTION_LABELS.flatMap(([key, label]) => {
    const text = copy?.[key]?.trim();
    return text ? [`${label}:\n${text}\n`] : [];
  }).join('\n');
}

/**
 * Saves an approved draft's cuts, posters and captions into a new folder
 * `<downloads>/Bike4Mind Productions/<slug>-<id>/` and returns it. Files are written exclusively,
 * so nothing that already exists is overwritten.
 */
export async function saveApprovedFiles(
  sources: ApprovedFileSources,
  production: Pick<StudioCompositionResponse, 'id' | 'title' | 'deliverables' | 'socialCopy'>,
  downloadsDirectory: string
): Promise<string> {
  const deliverables = production.deliverables ?? [];
  if (deliverables.length === 0) throw new Error('This draft has no finished cuts to save.');
  const downloads = [];
  for (const deliverable of deliverables) {
    const aspect = deliverable.aspectRatio.replace(':', 'x');
    // Carousel frames share an aspect, so their file names carry the 1-based frame number.
    const stem =
      deliverable.kind === 'image' && deliverable.order !== undefined
        ? `${aspect}-frame-${deliverable.order + 1}`
        : aspect;
    const cut = await download(sources, deliverable.fileId, deliverable.kind === 'image' ? IMAGE : VIDEO);
    downloads.push({ name: `${stem}.${cut.extension}`, bytes: cut.bytes });
    // A still may name itself as its poster; it is already saved.
    if (deliverable.posterFileId && deliverable.posterFileId !== deliverable.fileId) {
      const poster = await download(sources, deliverable.posterFileId, POSTER);
      downloads.push({ name: `${stem}-poster.${poster.extension}`, bytes: poster.bytes });
    }
  }

  const folder = await freshFolder(
    join(downloadsDirectory, APPROVED_FOLDER_NAME),
    `${folderSlug(production.title)}-${folderSlug(production.id)}`
  );
  for (const file of downloads) await writeFile(join(folder, file.name), file.bytes, { flag: 'wx' });
  await writeFile(join(folder, 'captions.txt'), captionsText(production.socialCopy), { flag: 'wx' });
  return folder;
}
