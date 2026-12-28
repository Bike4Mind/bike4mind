import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import {
  isStudioLocalFileId,
  studioFileMediaKind,
  StudioLocalFileIdSchema,
  studioTimelineFileIds,
  studioTimelineLocalFileIds,
  StudioTimelineOutputSchema,
  studioTotalFrames,
  type StudioCompositionResponse,
  type StudioOutputAspectRatio,
  type StudioTimeline,
} from '@bike4mind/common';
import { clipVariantFor, type ClipVariants } from '@shared/clipVariants';
import type { ProductionExportSource } from '@shared/productionExport';
import {
  isRenderInFlight,
  LOCAL_EXPORT_ID,
  missingLocalClipsMessage,
  type ProductionLocalExportEvent,
  type ProductionRenderJob,
} from '@shared/productions';
import type { MediaApiClient } from '../../media/MediaApiClient';
import { sanitizeFilename } from '../../sessionExport';
import type { ProductionMediaStore } from '../ProductionMediaStore';
import type { RenderExport } from './exportWindow';
import { localClips, missingClipLabels } from './localClips';
import { LocalExportError } from './LocalExportError';

const DELETED_MESSAGE = 'The exported file is no longer on this computer. Export it again.';

const recordSchema = z.object({
  id: z.string().regex(LOCAL_EXPORT_ID),
  groupId: z.string().regex(LOCAL_EXPORT_ID),
  fileId: StudioLocalFileIdSchema,
  output: StudioTimelineOutputSchema,
  durationSeconds: z.number().positive(),
  /** What "Save a copy" suggests. */
  fileName: z.string().min(1).max(300),
  createdAt: z.string(),
});
type ExportRecord = z.infer<typeof recordSchema>;

type LibraryFiles = Pick<MediaApiClient, 'getFile' | 'openVideoDownload'>;

type LiveExport = {
  scope: string;
  productionId: string;
  fileName: string;
  controller: AbortController;
  job: ProductionRenderJob;
};

type Batch = {
  scope: string;
  productionId: string;
  timeline: StudioTimeline;
  files: LibraryFiles;
  exports: LiveExport[];
  /** Aborted once every export of the batch was cancelled, which also stops its downloads. */
  controller: AbortController;
  running?: Promise<void>;
};

type Sources = {
  sources: Record<string, ProductionExportSource>;
  paths: Map<string, string>;
  /** By the clip's own file id. */
  variants: Map<string, ClipVariants>;
};

type ExportStore = Pick<
  ProductionMediaStore,
  | 'locate'
  | 'variants'
  | 'url'
  | 'readExports'
  | 'writeExports'
  | 'createExportWorkDirectory'
  | 'adoptExport'
  | 'sweepExportWork'
>;

export interface LocalExportsDeps {
  store(scope: string): ExportStore;
  currentScope(): string | null;
  render: RenderExport;
  onChanged(event: ProductionLocalExportEvent): void;
  warn(message: string): void;
  now?: () => Date;
}

/** The timeline with each clip playing the file laid out for `aspectRatio`, where it has one. */
function timelineFor(
  timeline: StudioTimeline,
  aspectRatio: StudioOutputAspectRatio,
  variants: Sources['variants']
): StudioTimeline {
  const tracks = timeline.tracks.map(track =>
    track.kind === 'video'
      ? {
          ...track,
          clips: track.clips.map(clip => ({
            ...clip,
            fileId: clipVariantFor(clip, aspectRatio, variants.get(clip.fileId)) ?? clip.fileId,
          })),
        }
      : track
  );
  return { ...timeline, tracks };
}

const newId = () => `export_${randomBytes(16).toString('hex')}`;

function userMessage(error: unknown): string {
  if (error instanceof LocalExportError) return error.message;
  if ((error as NodeJS.ErrnoException | null)?.code === 'ENOSPC') {
    return 'There is not enough free space on this computer to make the video.';
  }
  return 'The video could not be made. Try again.';
}

/**
 * Exports made on this computer, for timelines that use media kept here: nothing is charged or uploaded. They render
 * one at a time. A finished one is a kept file of its production, listed in the production's exports file; a running,
 * failed or cancelled one is only in memory.
 */
export class LocalExports {
  private readonly live = new Map<string, LiveExport>();
  private readonly batches = new Set<Batch>();
  private readonly swept = new Map<string, Promise<void>>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: LocalExportsDeps) {}

  async start(request: {
    scope: string;
    composition: Pick<StudioCompositionResponse, 'id' | 'title' | 'shots' | 'timeline'>;
    outputIds: readonly string[];
    files: LibraryFiles;
  }): Promise<ProductionRenderJob[]> {
    const { scope, composition, files } = request;
    const productionId = composition.id;
    const store = this.deps.store(scope);
    const missing = await missingClipLabels(localClips(composition), fileId => store.locate(productionId, fileId));
    if (missing.length > 0) throw new LocalExportError(missingLocalClipsMessage(missing));
    const outputs = composition.timeline.outputs.filter(output => request.outputIds.includes(output.id));
    if (outputs.length === 0) throw new LocalExportError('Pick at least one size to export.');
    await this.sweep(scope, productionId);

    const groupId = newId();
    const createdAt = (this.deps.now?.() ?? new Date()).toISOString();
    const batch: Batch = {
      scope,
      productionId,
      timeline: { ...composition.timeline, tracks: composition.timeline.tracks.filter(track => track.enabled) },
      files,
      controller: new AbortController(),
      exports: outputs.map(output => ({
        scope,
        productionId,
        fileName: `${sanitizeFilename(composition.title)} ${output.aspectRatio.replace(':', 'x')}.mp4`,
        controller: new AbortController(),
        job: {
          id: newId(),
          groupId,
          state: 'pending',
          progress: null,
          output,
          errorMessage: null,
          local: { url: null },
          fileId: null,
          durationSeconds: null,
          createdAt,
        },
      })),
    };
    for (const entry of batch.exports) this.live.set(entry.job.id, entry);
    this.batches.add(batch);
    this.queue = this.queue.then(() => {
      batch.running = this.run(batch).finally(() => this.batches.delete(batch));
      return batch.running;
    });
    return batch.exports.map(entry => entry.job);
  }

  async list(scope: string, productionId: string): Promise<ProductionRenderJob[]> {
    await this.sweep(scope, productionId);
    // Live is read before the records: an export finishing in between is then in at least one of them.
    const live = [...this.live.values()]
      .filter(entry => entry.scope === scope && entry.productionId === productionId)
      .map(entry => entry.job);
    const store = this.deps.store(scope);
    const records = await this.records(store, productionId);
    const finished = await Promise.all(records.map(record => this.finishedJob(store, productionId, record)));
    const finishedIds = new Set(finished.map(job => job.id));
    // Sizes render in the order picked, so finished before live keeps a batch in that order.
    return [...finished, ...live.filter(job => !finishedIds.has(job.id))];
  }

  cancel(scope: string, productionId: string, exportId: string): void {
    const entry = this.live.get(exportId);
    if (!entry || entry.scope !== scope || entry.productionId !== productionId) return;
    // From 'storing' on, the file is complete and about to be listed.
    if (entry.job.state !== 'pending' && entry.job.state !== 'running') return;
    entry.controller.abort();
    this.update(entry, { state: 'cancelled', progress: null });
    const batch = [...this.batches].find(candidate => candidate.exports.includes(entry));
    if (batch?.exports.every(other => !isRenderInFlight(other.job))) batch.controller.abort();
  }

  /** Cancels a production's exports and waits for the running one to let go of its files. */
  async stop(scope: string, productionId: string): Promise<void> {
    const own = [...this.batches].filter(batch => batch.scope === scope && batch.productionId === productionId);
    for (const entry of own.flatMap(batch => batch.exports)) this.cancel(scope, productionId, entry.job.id);
    await Promise.all(own.map(batch => batch.running));
    for (const [id, entry] of this.live) {
      if (entry.scope === scope && entry.productionId === productionId) this.live.delete(id);
    }
  }

  /** Where a finished export is, and the name to suggest for a copy. */
  async locate(scope: string, productionId: string, exportId: string): Promise<{ path: string; fileName: string }> {
    const store = this.deps.store(scope);
    const record = (await this.records(store, productionId)).find(candidate => candidate.id === exportId);
    const located = record && (await store.locate(productionId, record.fileId));
    if (!located) throw new LocalExportError(DELETED_MESSAGE);
    return { path: located.path, fileName: record.fileName };
  }

  async saveCopy(
    scope: string,
    productionId: string,
    exportId: string,
    pickPath: (fileName: string) => Promise<string | null>
  ): Promise<boolean> {
    const { fileName } = await this.locate(scope, productionId, exportId);
    const target = await pickPath(fileName);
    if (!target) return false;
    // Located again: the dialog can stay open for a long time.
    const { path } = await this.locate(scope, productionId, exportId);
    if (target === path) return true;
    try {
      await copyFile(path, target);
    } catch (error) {
      this.deps.warn(`PRODUCTIONS: could not save a copy of an export: ${String(error)}`);
      throw new LocalExportError(
        (error as NodeJS.ErrnoException).code === 'ENOSPC'
          ? 'There is not enough free space there to save the copy.'
          : 'The copy could not be saved there. Try another folder.'
      );
    }
    return true;
  }

  private async run(batch: Batch): Promise<void> {
    const { scope, productionId } = batch;
    const store = this.deps.store(scope);
    let work: string | undefined;
    try {
      batch.controller.signal.throwIfAborted();
      work = await store.createExportWorkDirectory(productionId);
      const begin = (entry?: LiveExport) => {
        if (entry?.job.state === 'pending') this.update(entry, { state: 'running', progress: 0 });
      };
      begin(batch.exports.find(entry => entry.job.state === 'pending'));
      const sources = await this.collectSources(batch, store, work);
      for (const entry of batch.exports) {
        begin(entry);
        if (isRenderInFlight(entry.job)) await this.renderOne(batch, entry, store, sources, work);
      }
    } catch (error) {
      for (const entry of batch.exports) this.fail(entry, error);
    } finally {
      if (work) {
        await rm(work, { recursive: true, force: true }).catch((error: unknown) =>
          this.deps.warn(`PRODUCTIONS: could not clean up after an export: ${String(error)}`)
        );
      }
    }
  }

  private async collectSources(batch: Batch, store: ExportStore, work: string): Promise<Sources> {
    const { timeline, productionId, files } = batch;
    const collected: Sources = { sources: {}, paths: new Map(), variants: new Map() };
    const add = (fileId: string, path: string, size: number, mimeType: string) => {
      const kind = studioFileMediaKind(mimeType);
      if (kind === 'other') throw new LocalExportError('A file on the timeline is not a video, image or sound.');
      collected.sources[fileId] = { kind, mimeType, size };
      collected.paths.set(fileId, path);
    };
    for (const fileId of studioTimelineLocalFileIds(timeline)) {
      const located = await store.locate(productionId, fileId);
      if (!located) throw new LocalExportError('A clip on the timeline is no longer on this computer.');
      add(fileId, located.path, located.size, located.mimeType);
      const variants = await store.variants(productionId, fileId);
      collected.variants.set(fileId, variants);
      for (const id of Object.values(variants)) {
        const variant = await store.locate(productionId, id);
        if (!variant) throw new LocalExportError('A clip on the timeline is no longer on this computer.');
        add(id, variant.path, variant.size, variant.mimeType);
      }
    }
    for (const [index, fileId] of studioTimelineFileIds(timeline).entries()) {
      const path = join(work, `source-${index}`);
      const mimeType = await this.download(files, fileId, path, batch.controller.signal);
      add(fileId, path, (await stat(path)).size, mimeType);
    }
    return collected;
  }

  private async download(files: LibraryFiles, fileId: string, path: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    try {
      const file = await files.getFile(fileId);
      signal.throwIfAborted();
      if (!file.download_url) {
        throw new LocalExportError(
          file.moderation_status === 'pending'
            ? 'A Library file on the timeline is still being saved. Try again in a moment.'
            : 'A Library file on the timeline cannot be downloaded.'
        );
      }
      const { stream } = await files.openVideoDownload(file.download_url, signal);
      await pipeline(stream, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
      return file.mime_type;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (signal.aborted || error instanceof LocalExportError || code === 'ENOSPC') throw error;
      this.deps.warn(`PRODUCTIONS: could not download an export source: ${String(error)}`);
      throw new LocalExportError('A Library file on the timeline could not be downloaded. Check your connection.');
    }
  }

  private async renderOne(
    batch: Batch,
    entry: LiveExport,
    store: ExportStore,
    { sources, paths, variants }: Sources,
    work: string
  ): Promise<void> {
    const { productionId, timeline } = batch;
    const { signal } = entry.controller;
    const { job, fileName } = entry;
    const outputPath = join(work, `${job.id}.mp4`);
    try {
      await this.deps.render({
        job: { timeline: timelineFor(timeline, job.output.aspectRatio, variants), output: job.output, sources },
        paths,
        outputPath,
        signal,
        onProgress: fraction => {
          const progress = Math.floor(fraction * 100) / 100;
          if (entry.job.state === 'running' && progress !== entry.job.progress) this.update(entry, { progress });
        },
      });
      signal.throwIfAborted();
      this.update(entry, { state: 'storing', progress: null });
      const record: ExportRecord = {
        id: job.id,
        groupId: job.groupId,
        fileId: await store.adoptExport(productionId, outputPath),
        output: job.output,
        durationSeconds: studioTotalFrames(timeline) / timeline.fps,
        fileName,
        createdAt: job.createdAt,
      };
      try {
        const records = await this.records(store, productionId);
        await store.writeExports(productionId, JSON.stringify([...records, record]));
      } catch (error) {
        const orphan = await store.locate(productionId, record.fileId);
        if (orphan) await rm(orphan.path, { force: true });
        throw error;
      }
      this.update(entry, await this.finishedJob(store, productionId, record));
      this.live.delete(job.id);
    } catch (error) {
      this.fail(entry, error);
    } finally {
      await rm(outputPath, { force: true }).catch(() => {});
    }
  }

  private fail(entry: LiveExport, error: unknown): void {
    if (!isRenderInFlight(entry.job)) return;
    this.deps.warn(`PRODUCTIONS: a local export failed: ${String(error)}`);
    this.update(entry, { state: 'failed', progress: null, errorMessage: userMessage(error) });
  }

  private update(entry: LiveExport, patch: Partial<ProductionRenderJob>): void {
    entry.job = { ...entry.job, ...patch };
    if (this.deps.currentScope() === entry.scope) this.deps.onChanged({ id: entry.productionId, job: entry.job });
  }

  private async finishedJob(
    store: ExportStore,
    productionId: string,
    record: ExportRecord
  ): Promise<ProductionRenderJob> {
    const { id, groupId, fileId, output, durationSeconds, createdAt } = record;
    const kept = await store.locate(productionId, fileId);
    return {
      id,
      groupId,
      state: 'succeeded',
      progress: 1,
      output,
      errorMessage: null,
      local: { url: kept ? store.url(productionId, fileId) : null },
      fileId: null,
      durationSeconds,
      createdAt,
    };
  }

  private async records(store: ExportStore, productionId: string): Promise<ExportRecord[]> {
    const text = await store.readExports(productionId);
    if (text === null) return [];
    try {
      const raw: unknown = JSON.parse(text);
      return (Array.isArray(raw) ? raw : []).flatMap(item => {
        const parsed = recordSchema.safeParse(item);
        return parsed.success && isStudioLocalFileId(parsed.data.fileId) ? [parsed.data] : [];
      });
    } catch {
      this.deps.warn("PRODUCTIONS: a production's list of local exports could not be read");
      return [];
    }
  }

  /** Once per production per app run, before its first export here, so it only ever finds leftovers. */
  private sweep(scope: string, productionId: string): Promise<void> {
    const key = `${scope}/${productionId}`;
    const running =
      this.swept.get(key) ??
      this.deps
        .store(scope)
        .sweepExportWork(productionId)
        .catch((error: unknown) => this.deps.warn(`PRODUCTIONS: could not clear old export files: ${String(error)}`));
    this.swept.set(key, running);
    return running;
  }
}
