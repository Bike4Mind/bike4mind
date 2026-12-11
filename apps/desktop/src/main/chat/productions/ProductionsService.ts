import {
  MAX_VIDEO_OUTPUT_BYTES,
  defaultStudioTimeline,
  type StudioCompositionResponse,
  type StudioCompositionSummaryResponse,
  type StudioRenderJob,
} from '@bike4mind/common';
import type {
  ProductionBrandKitUpdate,
  ProductionBriefUpdate,
  ProductionLibraryImage,
  ProductionLibraryImagesRequest,
  ProductionCreate,
  ProductionDetail,
  ProductionFileRef,
  ProductionMedia,
  ProductionRef,
  ProductionRename,
  ProductionRenderJob,
  ProductionRenderRequest,
  ProductionReorder,
  ProductionsListRequest,
  ProductionsPage,
  ProductionsResult,
  ProductionSummary,
} from '@shared/productions';
import { studioFileMediaKind } from '@bike4mind/common';
import type {
  ProductionActionCall,
  ProductionAsset,
  ProductionEditorState,
  ProductionSaveShots,
  ProductionSaveTimeline,
  ProductionSpeechScript,
  ProductionVariation,
} from '@shared/productions';
import type { ProductionActionResponse } from '@bike4mind/common';
import type { MediaApiClient } from '../media/MediaApiClient';
import { isSupportedMediaType, parseMediaUrl, type MediaStore } from '../media/MediaStore';
import { ProductionsError, type ProductionsClient } from './ProductionsClient';
import { ReorderError, reorderTrackClips } from './reorderClips';

/** The MediaStore bucket finished renders download into. Cleared at start and on an account change. */
export const PRODUCTIONS_BUCKET = 'productions-cache';

export const PRODUCTIONS_PAGE_SIZE = 50;

/** The picker's one page of Library images; the search route caps it at 100. */
export const LIBRARY_IMAGES_LIMIT = 60;

/** Poster downloads at once: a page of rows asks for every visible poster together. */
const MAX_CONCURRENT_POSTERS = 4;

/** Bytes. A take or product photo; anything larger is not worth a list thumbnail. */
const MAX_POSTER_BYTES = 20 * 1024 * 1024;

/**
 * The image a list row shows: the chosen take of the shot behind the first video clip, else the first
 * shot with a chosen take, else the brief's product photo. Takes are images; a shot's clip is a video.
 */
export function posterFileId(composition: StudioCompositionResponse): string | null {
  const takeByFile = new Map<string, string>();
  for (const shot of composition.shots) {
    if (!shot.chosenFileId) continue;
    for (const fileId of [shot.clipFileId, shot.chosenFileId]) {
      if (fileId && !takeByFile.has(fileId)) takeByFile.set(fileId, shot.chosenFileId);
    }
  }
  const firstClips = composition.timeline.tracks
    .filter(track => track.kind === 'video')
    .flatMap(track => track.clips)
    .sort((a, b) => a.startMs - b.startMs);
  for (const clip of firstClips) {
    const take = takeByFile.get(clip.fileId);
    if (take) return take;
  }
  return (
    composition.shots.find(shot => shot.chosenFileId)?.chosenFileId ??
    composition.brief.productFileId ??
    composition.brandKit.productFileIds[0] ??
    null
  );
}

export interface ProductionsDeps {
  /** The bearer-bound clients and the account scope they belong to, or null when signed out. */
  connection(): { scope: string; productions: ProductionsClient; files: MediaApiClient } | null;
  media: Pick<MediaStore, 'saveStream' | 'clearReusableBucket' | 'locate'>;
  /** Shows a local file in the file manager. */
  reveal?: (path: string) => void;
}

export function toSummary(composition: StudioCompositionSummaryResponse): ProductionSummary {
  return {
    id: composition.id,
    title: composition.title,
    template: composition.template,
    updatedAt: composition.updatedAt.toISOString(),
    ...(composition.review && {
      review: {
        status: composition.review.status,
        ...(composition.review.note !== undefined && { note: composition.review.note }),
      },
    }),
    ...(composition.source && { source: composition.source }),
  };
}

export function toDetail(composition: StudioCompositionResponse): ProductionDetail {
  const shotTitleByFile = new Map<string, string>();
  for (const shot of composition.shots) {
    for (const fileId of [shot.clipFileId, shot.chosenFileId]) {
      if (fileId && !shotTitleByFile.has(fileId)) shotTitleByFile.set(fileId, shot.title);
    }
  }
  const { timeline } = composition;
  let otherClipCount = 0;
  const videoTracks: ProductionDetail['videoTracks'] = [];
  for (const track of timeline.tracks) {
    if (track.kind !== 'video') {
      otherClipCount += track.clips.length;
      continue;
    }
    const sorted = [...track.clips].sort((a, b) => a.startMs - b.startMs);
    // Numbered by id, not position, so a fallback label stays with its clip when the order changes.
    const ordinal = new Map(
      [...track.clips]
        .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))
        .map((clip, i) => [clip.id, i + 1])
    );
    videoTracks.push({
      id: track.id,
      enabled: track.enabled,
      clips: sorted.map(clip => ({
        id: clip.id,
        label: shotTitleByFile.get(clip.fileId) ?? `Clip ${ordinal.get(clip.id)}`,
        startMs: clip.startMs,
        durationMs: clip.durationMs,
      })),
    });
  }
  return {
    ...toSummary(composition),
    durationMs: timeline.durationMs,
    outputs: timeline.outputs.map(({ id, aspectRatio, width, height }) => ({ id, aspectRatio, width, height })),
    videoTracks,
    otherClipCount,
    brief: composition.brief,
    brandKit: composition.brandKit,
    deliverables: composition.deliverables ?? [],
    ...(composition.socialCopy && { socialCopy: composition.socialCopy }),
  };
}

export function toEditorState(composition: StudioCompositionResponse): ProductionEditorState {
  return {
    ...composition,
    createdAt: composition.createdAt.toISOString(),
    updatedAt: composition.updatedAt.toISOString(),
  };
}

/** Bytes. A take, voice line or music bed; video takes use the export cap. */
const MAX_ASSET_BYTES = 50 * 1024 * 1024;

export function toRenderJob(job: StudioRenderJob): ProductionRenderJob {
  return {
    id: job.id,
    groupId: job.groupId,
    state: job.state,
    progress: job.progress,
    output: job.output,
    errorMessage: job.error?.message ?? null,
    fileId: job.file?.fileId ?? null,
    durationSeconds: job.file?.durationSeconds ?? null,
    createdAt: job.createdAt,
  };
}

async function settle<T>(work: () => Promise<T>): Promise<ProductionsResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof ProductionsError) return { ok: false, error: { kind: error.kind, message: error.message } };
    if (error instanceof ReorderError) return { ok: false, error: { kind: 'failed', message: error.message } };
    return { ok: false, error: { kind: 'failed', message: error instanceof Error ? error.message : String(error) } };
  }
}

/**
 * The Productions tab's main-process half. Failures come back as a `ProductionsResult` rather than
 * a thrown error, because an IPC rejection loses everything but its message and the tab needs the kind.
 */
export class ProductionsService {
  private scope: string | null = null;
  private readonly stored = new Map<string, Promise<ProductionMedia>>();
  private readonly posters = new Map<string, Promise<ProductionMedia | null>>();
  private readonly images = new Map<string, Promise<ProductionMedia | null>>();
  private readonly assets = new Map<string, Promise<ProductionAsset>>();
  private posterSlots = MAX_CONCURRENT_POSTERS;
  private readonly posterQueue: Array<() => void> = [];
  private clearing: Promise<void>;

  constructor(private readonly deps: ProductionsDeps) {
    // Files from an earlier run are unreachable (nothing maps a render to them any more).
    this.clearing = this.clearBucket();
  }

  private clearBucket(): Promise<void> {
    return this.deps.media.clearReusableBucket(PRODUCTIONS_BUCKET).catch(() => {});
  }

  list(request: ProductionsListRequest): Promise<ProductionsResult<ProductionsPage>> {
    return settle(async () => {
      const skip = request.skip ?? 0;
      const rows = await this.connect().productions.list({
        limit: PRODUCTIONS_PAGE_SIZE,
        skip,
        ...(request.review && { review: request.review }),
      });
      return {
        items: rows.map(toSummary),
        nextSkip: rows.length < PRODUCTIONS_PAGE_SIZE ? null : skip + rows.length,
      };
    });
  }

  get(ref: ProductionRef): Promise<ProductionsResult<ProductionDetail>> {
    return settle(async () => toDetail(await this.connect().productions.get(ref.id)));
  }

  create(request: ProductionCreate): Promise<ProductionsResult<ProductionDetail>> {
    return settle(async () => {
      const { sizing, ...body } = request;
      const timeline = sizing ? defaultStudioTimeline(request.template, sizing) : undefined;
      return toDetail(await this.connect().productions.create({ ...body, ...(timeline && { timeline }) }));
    });
  }

  remove(ref: ProductionRef): Promise<ProductionsResult<ProductionRef>> {
    return settle(async () => {
      await this.connect().productions.remove(ref.id);
      this.posters.delete(ref.id);
      return { id: ref.id };
    });
  }

  /** Read once per production per app run; a failure is not cached, so the row can ask again. */
  poster(ref: ProductionRef): Promise<ProductionsResult<ProductionMedia | null>> {
    return settle(async () => {
      const connection = this.connect();
      const cached = this.posters.get(ref.id);
      if (cached) return cached;
      const scope = this.scope;
      const load = this.withPosterSlot(() => this.loadPoster(ref.id, connection)).catch((error: unknown) => {
        if (this.scope === scope) this.posters.delete(ref.id);
        throw error;
      });
      this.posters.set(ref.id, load);
      return load;
    });
  }

  rename(request: ProductionRename): Promise<ProductionsResult<ProductionDetail>> {
    return settle(async () =>
      toDetail(await this.connect().productions.update(request.id, { title: request.title }, 'Renaming the production'))
    );
  }

  reorder(request: ProductionReorder): Promise<ProductionsResult<ProductionDetail>> {
    return settle(async () => {
      const { productions } = this.connect();
      // Re-read first: PATCH replaces the whole timeline, so it must be built from the newest one.
      const current = await productions.get(request.id);
      const timeline = reorderTrackClips(current.timeline, request.trackId, request.clipIds);
      const saved = toDetail(await productions.update(request.id, { timeline }, 'Saving the clip order'));
      // The poster follows the first clip, which the new order may have changed.
      this.posters.delete(request.id);
      return saved;
    });
  }

  renders(ref: ProductionRef): Promise<ProductionsResult<ProductionRenderJob[]>> {
    return settle(async () => (await this.connect().productions.renders(ref.id)).map(toRenderJob));
  }

  render(request: ProductionRenderRequest): Promise<ProductionsResult<ProductionRenderJob[]>> {
    return settle(async () =>
      (await this.connect().productions.render(request.id, request.outputIds)).map(toRenderJob)
    );
  }

  media(ref: ProductionFileRef): Promise<ProductionsResult<ProductionMedia>> {
    return settle(async () => {
      const { files } = this.connect();
      const cached = this.stored.get(ref.fileId);
      if (cached) return cached;
      const scope = this.scope;
      const download = this.download(ref.fileId, files).catch((error: unknown) => {
        // A failure is not cached, so asking again retries it.
        if (this.scope === scope) this.stored.delete(ref.fileId);
        throw error;
      });
      this.stored.set(ref.fileId, download);
      return download;
    });
  }

  reveal(ref: ProductionFileRef): Promise<ProductionsResult<null>> {
    return settle(async () => {
      const downloaded = await this.media(ref);
      if (!downloaded.ok) throw new ProductionsError(downloaded.error.kind, downloaded.error.message);
      const parsed = parseMediaUrl(downloaded.value.url);
      const located = parsed ? await this.deps.media.locate(parsed.sessionId, parsed.name) : null;
      if (!located || !this.deps.reveal) throw new ProductionsError('failed', 'The export is not on this computer.');
      this.deps.reveal(located.path);
      return null;
    });
  }

  updateBrief(request: ProductionBriefUpdate): Promise<ProductionsResult<ProductionDetail>> {
    return settle(async () => {
      const saved = toDetail(
        await this.connect().productions.update(request.id, { brief: request.brief }, 'Saving the brief')
      );
      // The brief's product photo can be the list poster.
      this.posters.delete(request.id);
      return saved;
    });
  }

  updateBrandKit(request: ProductionBrandKitUpdate): Promise<ProductionsResult<ProductionDetail>> {
    return settle(async () => {
      const saved = toDetail(
        await this.connect().productions.update(request.id, { brandKit: request.brandKit }, 'Saving the brand kit')
      );
      this.posters.delete(request.id);
      return saved;
    });
  }

  libraryImages(request: ProductionLibraryImagesRequest): Promise<ProductionsResult<ProductionLibraryImage[]>> {
    return settle(async () => {
      const files = await this.connect().productions.searchImages(request.query, LIBRARY_IMAGES_LIMIT);
      return files
        .filter(file => file.mime_type.startsWith('image/') && file.moderation_status !== 'blocked')
        .map(file => ({ id: file.id, fileName: file.file_name, createdAt: file.created_at }));
    });
  }

  /** Read once per file per app run; a failure or a not-yet-downloadable file is not cached. */
  image(ref: ProductionFileRef): Promise<ProductionsResult<ProductionMedia | null>> {
    return settle(async () => {
      const { files } = this.connect();
      const cached = this.images.get(ref.fileId);
      if (cached) return cached;
      const scope = this.scope;
      const load = this.withPosterSlot(() => this.loadImage(ref.fileId, files)).then(
        media => {
          if (!media && this.scope === scope) this.images.delete(ref.fileId);
          return media;
        },
        (error: unknown) => {
          if (this.scope === scope) this.images.delete(ref.fileId);
          throw error;
        }
      );
      this.images.set(ref.fileId, load);
      return load;
    });
  }

  /* --- Shots board and timeline editing --- */

  editor(ref: ProductionRef): Promise<ProductionsResult<ProductionEditorState>> {
    return settle(async () => toEditorState(await this.connect().productions.get(ref.id)));
  }

  saveTimeline(request: ProductionSaveTimeline): Promise<ProductionsResult<ProductionEditorState>> {
    return settle(async () => {
      const saved = await this.connect().productions.update(
        request.id,
        { timeline: request.timeline },
        'Saving the timeline'
      );
      this.posters.delete(request.id);
      return toEditorState(saved);
    });
  }

  saveShots(request: ProductionSaveShots): Promise<ProductionsResult<ProductionEditorState>> {
    return settle(async () => {
      const saved = await this.connect().productions.update(request.id, { shots: request.shots }, 'Saving the shots');
      this.posters.delete(request.id);
      return toEditorState(saved);
    });
  }

  action(request: ProductionActionCall): Promise<ProductionsResult<ProductionActionResponse>> {
    return settle(async () => {
      const result = await this.connect().productions.action(request.id, {
        action: request.action,
        runId: request.runId,
      });
      this.posters.delete(request.id);
      return result;
    });
  }

  /** A director tool call changed the production, so its list poster is read again. */
  forgetPoster(id: string): void {
    this.posters.delete(id);
  }

  variation(request: ProductionVariation): Promise<ProductionsResult<ProductionDetail>> {
    return settle(async () => toDetail(await this.connect().productions.createFromBody(request.body)));
  }

  /** Read once per file per app run; a failure is not cached, so asking again retries it. */
  asset(ref: ProductionFileRef): Promise<ProductionsResult<ProductionAsset>> {
    return settle(async () => {
      const { files } = this.connect();
      const cached = this.assets.get(ref.fileId);
      if (cached) return cached;
      const scope = this.scope;
      const load = this.loadAsset(ref.fileId, files).catch((error: unknown) => {
        if (this.scope === scope) this.assets.delete(ref.fileId);
        throw error;
      });
      this.assets.set(ref.fileId, load);
      return load;
    });
  }

  private async loadImage(fileId: string, files: MediaApiClient): Promise<ProductionMedia | null> {
    await this.clearing;
    const file = await files.getFile(fileId).catch(() => null);
    if (!file?.download_url || !file.mime_type.startsWith('image/')) return null;
    const opened = await files.openVideoDownload(file.download_url, new AbortController().signal);
    const type = isSupportedMediaType(opened.contentType) ? opened.contentType : file.mime_type;
    if (!isSupportedMediaType(type)) return null;
    const saved = await this.deps.media.saveStream(PRODUCTIONS_BUCKET, opened.stream, type, MAX_POSTER_BYTES);
    return { url: saved.url, mimeType: saved.mimeType };
  }

  speechScript(ref: ProductionFileRef): Promise<ProductionsResult<ProductionSpeechScript | null>> {
    return settle(async () => this.connect().productions.speechScript(ref.fileId));
  }

  private async loadAsset(fileId: string, files: MediaApiClient): Promise<ProductionAsset> {
    await this.clearing;
    const file = await files.getFile(fileId).catch((error: unknown) => {
      throw new ProductionsError(
        'failed',
        `Reading a Library file failed: ${error instanceof Error ? error.message : String(error)}`
      );
    });
    const base = {
      id: fileId,
      fileName: file.file_name,
      mimeType: file.mime_type,
      mediaKind: studioFileMediaKind(file.mime_type),
    };
    // Still scanning, or blocked: listed by name only. A pending file is not cached, so a later read can play it.
    if (!file.download_url) {
      if (file.moderation_status === 'pending')
        throw new ProductionsError('not-ready', 'The file is still being saved.');
      return { ...base, url: null };
    }
    if (base.mediaKind === 'other' || !isSupportedMediaType(file.mime_type)) return { ...base, url: null };
    const limit = base.mediaKind === 'video' ? MAX_VIDEO_OUTPUT_BYTES : MAX_ASSET_BYTES;
    // Answered (and cached) without a download, so an oversized file is not fetched again on every asset change.
    if (file.file_size > limit) return { ...base, url: null };
    const opened = await files.openVideoDownload(file.download_url, new AbortController().signal);
    const type = isSupportedMediaType(opened.contentType) ? opened.contentType : file.mime_type;
    const saved = await this.deps.media.saveStream(PRODUCTIONS_BUCKET, opened.stream, type, limit);
    return { ...base, url: saved.url };
  }

  /** The current connection; an account change drops the downloads tied to the previous one. */
  private connect() {
    const connection = this.deps.connection();
    if (!connection) throw new ProductionsError('signed-out', 'Sign in to see your Productions.');
    if (connection.scope !== this.scope) {
      if (this.scope !== null) this.clearing = this.clearing.then(() => this.clearBucket());
      this.scope = connection.scope;
      this.stored.clear();
      this.posters.clear();
      this.images.clear();
      this.assets.clear();
    }
    return connection;
  }

  private async withPosterSlot<T>(work: () => Promise<T>): Promise<T> {
    if (this.posterSlots > 0) this.posterSlots--;
    else await new Promise<void>(resolve => this.posterQueue.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.posterQueue.shift();
      if (next) next();
      else this.posterSlots++;
    }
  }

  private async loadPoster(
    id: string,
    { productions, files }: { productions: ProductionsClient; files: MediaApiClient }
  ): Promise<ProductionMedia | null> {
    const fileId = posterFileId(await productions.get(id));
    if (!fileId) return null;
    await this.clearing;
    const file = await files.getFile(fileId).catch(() => null);
    // A missing, blocked or still-scanning take just leaves the row on its placeholder.
    if (!file?.download_url || !file.mime_type.startsWith('image/')) return null;
    const opened = await files.openVideoDownload(file.download_url, new AbortController().signal);
    const type = isSupportedMediaType(opened.contentType) ? opened.contentType : file.mime_type;
    if (!isSupportedMediaType(type)) return null;
    const saved = await this.deps.media.saveStream(PRODUCTIONS_BUCKET, opened.stream, type, MAX_POSTER_BYTES);
    return { url: saved.url, mimeType: saved.mimeType };
  }

  private async download(fileId: string, files: MediaApiClient): Promise<ProductionMedia> {
    await this.clearing;
    const file = await files.getFile(fileId).catch((error: unknown) => {
      // getFile words its failure for an input image; say what this read was for.
      throw new ProductionsError(
        'failed',
        `Reading the export failed: ${error instanceof Error ? error.message : String(error)}`
      );
    });
    if (file.moderation_status === 'blocked') throw new ProductionsError('failed', 'This export was blocked.');
    // The job can turn succeeded a moment before its file serves a URL; the web retries the same way.
    if (!file.download_url) throw new ProductionsError('not-ready', 'The export is still being saved.');
    const opened = await files.openVideoDownload(file.download_url, new AbortController().signal);
    const type = isSupportedMediaType(opened.contentType) ? opened.contentType : file.mime_type || 'video/mp4';
    const saved = await this.deps.media.saveStream(PRODUCTIONS_BUCKET, opened.stream, type, MAX_VIDEO_OUTPUT_BYTES);
    return { url: saved.url, mimeType: saved.mimeType };
  }
}
