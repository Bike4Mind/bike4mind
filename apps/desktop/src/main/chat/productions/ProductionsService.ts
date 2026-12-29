import {
  MAX_VIDEO_OUTPUT_BYTES,
  defaultStudioTimeline,
  isStudioLocalFileId,
  studioCompositionLocalFileIds,
  studioLocalFileMedia,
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
  ProductionAssetRef,
  ProductionFileRef,
  ProductionLocalExportRef,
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
import type { ProductionMediaStore } from './ProductionMediaStore';
import { localClips, missingClipLabels } from './localExport/localClips';
import type { LocalExports } from './localExport/LocalExports';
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
  /** Media the local Direct steps kept on this computer. Absent in tests that do not use it. */
  productionMedia?: (
    scope: string
  ) => Pick<ProductionMediaStore, 'locate' | 'url' | 'variants' | 'removeProduction' | 'copy'>;
  productionMediaScope?: () => string | null;
  /** Renders the timelines that use media kept on this computer. */
  localExports?: Pick<LocalExports, 'start' | 'list' | 'cancel' | 'stop' | 'locate' | 'saveCopy'>;
  warn?: (message: string) => void;
  /** Shows a local file in the file manager. */
  reveal?: (path: string) => void;
}

export function toSummary(composition: StudioCompositionSummaryResponse): ProductionSummary {
  return {
    id: composition.id,
    title: composition.title,
    template: composition.template,
    updatedAt: composition.updatedAt.toISOString(),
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
        ...(isStudioLocalFileId(clip.fileId) && { localOnly: true }),
      })),
    });
  }
  return {
    ...toSummary(composition),
    durationMs: timeline.durationMs,
    outputs: timeline.outputs.map(({ id, aspectRatio, width, height }) => ({ id, aspectRatio, width, height })),
    videoTracks,
    otherClipCount,
    localOnlyClips: localClips(composition).map(clip => clip.label),
    brief: composition.brief,
    brandKit: composition.brandKit,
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

const newestFirst = (jobs: ProductionRenderJob[]): ProductionRenderJob[] =>
  jobs.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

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
  private readonly exportAdmissions = new Map<string, Promise<unknown>>();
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

  /** The production as the tab shows it, naming the local clips whose file is not on this computer. */
  async describe(composition: StudioCompositionResponse, scope: string): Promise<ProductionDetail> {
    this.requireCurrentScope(scope);
    const detail = toDetail(composition);
    const store = this.deps.productionMedia?.(scope);
    if (!store) return detail;
    const missing = await missingClipLabels(localClips(composition), fileId => store.locate(composition.id, fileId));
    this.requireCurrentScope(scope);
    return missing.length > 0 ? { ...detail, missingLocalClips: missing } : detail;
  }

  list(request: ProductionsListRequest): Promise<ProductionsResult<ProductionsPage>> {
    return settle(async () => {
      const skip = request.skip ?? 0;
      const rows = await this.connect().productions.list({ limit: PRODUCTIONS_PAGE_SIZE, skip });
      return {
        items: rows.map(toSummary),
        nextSkip: rows.length < PRODUCTIONS_PAGE_SIZE ? null : skip + rows.length,
      };
    });
  }

  get(ref: ProductionRef): Promise<ProductionsResult<ProductionDetail>> {
    return settle(async () => {
      const { productions, scope } = this.connect();
      return this.describe(await productions.get(ref.id), scope);
    });
  }

  create(request: ProductionCreate): Promise<ProductionsResult<ProductionDetail>> {
    return settle(async () => {
      const { sizing, ...body } = request;
      const timeline = sizing ? defaultStudioTimeline(request.template, sizing) : undefined;
      const { productions, scope } = this.connect();
      return this.describe(await productions.create({ ...body, ...(timeline && { timeline }) }), scope);
    });
  }

  remove(ref: ProductionRef): Promise<ProductionsResult<ProductionRef>> {
    return settle(async () => {
      const { productions, scope } = this.connect();
      return this.serializeExportAdmission(scope, ref.id, async () => {
        await productions.remove(ref.id);
        this.posters.delete(ref.id);
        await this.deps.localExports?.stop(scope, ref.id);
        await this.deps
          .productionMedia?.(scope)
          .removeProduction(ref.id)
          .catch((error: unknown) => {
            this.deps.warn?.(`Could not remove the production's local media: ${String(error)}`);
          });
        return { id: ref.id };
      });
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
    return settle(async () => {
      const { productions, scope } = this.connect();
      return this.describe(
        await productions.update(request.id, { title: request.title }, 'Renaming the production'),
        scope
      );
    });
  }

  reorder(request: ProductionReorder): Promise<ProductionsResult<ProductionDetail>> {
    return settle(async () => {
      const { productions, scope } = this.connect();
      // Re-read first: PATCH replaces the whole timeline, so it must be built from the newest one.
      const current = await productions.get(request.id);
      const timeline = reorderTrackClips(current.timeline, request.trackId, request.clipIds);
      const saved = await this.describe(
        await productions.update(request.id, { timeline }, 'Saving the clip order'),
        scope
      );
      // The poster follows the first clip, which the new order may have changed.
      this.posters.delete(request.id);
      return saved;
    });
  }

  renders(ref: ProductionRef): Promise<ProductionsResult<ProductionRenderJob[]>> {
    return settle(async () => {
      const { productions, scope } = this.connect();
      const [server, local] = await Promise.allSettled([
        productions.renders(ref.id),
        this.deps.localExports?.list(scope, ref.id) ?? [],
      ]);
      this.requireCurrentScope(scope);
      if (local.status === 'rejected') {
        if (server.status === 'rejected' || server.value.length === 0) throw local.reason;
        this.deps.warn?.(`PRODUCTIONS: listing only server exports: ${String(local.reason)}`);
        return newestFirst(server.value.map(toRenderJob));
      }
      if (server.status === 'rejected') {
        // Exports on this computer stay reachable while the server is not.
        if (local.value.length === 0) throw server.reason;
        this.deps.warn?.(`PRODUCTIONS: listing only local exports: ${String(server.reason)}`);
        return newestFirst(local.value);
      }
      return newestFirst([...local.value, ...server.value.map(toRenderJob)]);
    });
  }

  render(request: ProductionRenderRequest): Promise<ProductionsResult<ProductionRenderJob[]>> {
    return settle(async () => {
      const { productions, files, scope } = this.connect();
      return this.serializeExportAdmission(scope, request.id, async () => {
        const composition = await productions.get(request.id);
        this.requireCurrentScope(scope);
        if (localClips(composition).length > 0) {
          return this.localExports().start({ scope, composition, outputIds: request.outputIds, files });
        }
        if (request.local) {
          throw new ProductionsError(
            'failed',
            'The timeline no longer uses media on this computer, so this export would be billed. Reopen the production and export again.'
          );
        }
        return (await productions.render(request.id, request.outputIds)).map(toRenderJob);
      });
    });
  }

  cancelLocalExport(ref: ProductionLocalExportRef): Promise<ProductionsResult<null>> {
    return settle(async () => {
      this.localExports().cancel(this.connect().scope, ref.id, ref.exportId);
      return null;
    });
  }

  revealLocalExport(ref: ProductionLocalExportRef): Promise<ProductionsResult<null>> {
    return settle(async () => {
      const { scope } = this.connect();
      const { path } = await this.localExports().locate(scope, ref.id, ref.exportId);
      this.requireCurrentScope(scope);
      this.deps.reveal?.(path);
      return null;
    });
  }

  saveLocalExport(
    ref: ProductionLocalExportRef,
    pickPath: (fileName: string) => Promise<string | null>
  ): Promise<ProductionsResult<boolean>> {
    return settle(async () => this.localExports().saveCopy(this.connect().scope, ref.id, ref.exportId, pickPath));
  }

  private requireCurrentScope(scope: string): void {
    if (this.deps.productionMediaScope && this.deps.productionMediaScope() !== scope) {
      throw new ProductionsError('failed', 'The account changed. Reopen the production.');
    }
  }

  /** Deletion drains exports admitted before it, and holds later requests until the production is gone. */
  private async serializeExportAdmission<T>(scope: string, id: string, work: () => Promise<T>): Promise<T> {
    const key = `${scope}/${id}`;
    const previous = this.exportAdmissions.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.exportAdmissions.set(key, next);
    try {
      return await next;
    } finally {
      if (this.exportAdmissions.get(key) === next) this.exportAdmissions.delete(key);
    }
  }

  private localExports() {
    if (!this.deps.localExports) throw new ProductionsError('failed', 'This app cannot export on this computer.');
    return this.deps.localExports;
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
      const { productions, scope } = this.connect();
      const saved = await this.describe(
        await productions.update(request.id, { brief: request.brief }, 'Saving the brief'),
        scope
      );
      // The brief's product photo can be the list poster.
      this.posters.delete(request.id);
      return saved;
    });
  }

  updateBrandKit(request: ProductionBrandKitUpdate): Promise<ProductionsResult<ProductionDetail>> {
    return settle(async () => {
      const { productions, scope } = this.connect();
      const saved = await this.describe(
        await productions.update(request.id, { brandKit: request.brandKit }, 'Saving the brand kit'),
        scope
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
    return settle(async () => {
      const { productions, scope } = this.connect();
      const created = await productions.createFromBody(request.body);
      // The copy names the source's local files, so it gets its own copies of them.
      if (request.fromId) {
        await this.deps
          .productionMedia?.(scope)
          .copy(request.fromId, created.id, studioCompositionLocalFileIds(created))
          .catch((error: unknown) => {
            this.deps.warn?.(`Could not copy the production's local media: ${String(error)}`);
          });
      }
      return this.describe(created, scope);
    });
  }

  /** Read once per file per app run; a failure is not cached, so asking again retries it. */
  asset(ref: ProductionAssetRef): Promise<ProductionsResult<ProductionAsset>> {
    if (isStudioLocalFileId(ref.fileId)) return settle(() => this.localAsset(ref));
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

  /** Not cached: a stat per ask, so a file that comes back (or goes) shows as it is. */
  private async localAsset(ref: ProductionAssetRef): Promise<ProductionAsset> {
    const media = studioLocalFileMedia(ref.fileId);
    if (!media) throw new ProductionsError('failed', 'Not a local file.');
    const scope = this.deps.productionMediaScope?.();
    const store = scope ? this.deps.productionMedia?.(scope) : undefined;
    const { productionId } = ref;
    const found = store && productionId ? await store.locate(productionId, ref.fileId) : null;
    const files = found && store && productionId ? await store.variants(productionId, ref.fileId) : {};
    const here = found && store && productionId && this.deps.productionMediaScope?.() === scope;
    return {
      id: ref.fileId,
      fileName: ref.fileId,
      mimeType: media.mimeType,
      mediaKind: media.kind,
      url: here ? store.url(productionId, ref.fileId) : null,
      localOnly: true,
      ...(here && Object.keys(files).length > 0
        ? {
            variants: Object.fromEntries(
              Object.entries(files).map(([ratio, id]) => [ratio, store.url(productionId, id)])
            ),
          }
        : {}),
    };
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
    { productions, files, scope }: { productions: ProductionsClient; files: MediaApiClient; scope: string }
  ): Promise<ProductionMedia | null> {
    const fileId = posterFileId(await productions.get(id));
    if (!fileId) return null;
    if (isStudioLocalFileId(fileId)) {
      const store = this.deps.productionMedia?.(scope);
      const media = studioLocalFileMedia(fileId);
      if (!store || media?.kind !== 'image' || !(await store.locate(id, fileId))) return null;
      return { url: store.url(id, fileId), mimeType: media.mimeType };
    }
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
