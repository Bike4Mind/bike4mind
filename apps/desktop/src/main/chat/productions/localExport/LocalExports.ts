import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import {
  MAX_VIDEO_OUTPUT_BYTES,
  STUDIO_OUTPUT_ASPECT_RATIOS,
  STUDIO_TRACK_FILE_KINDS,
  studioFileMediaKind,
  studioRenderBareMimeType,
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
import { openExportSource } from './openExportSource';

const MAX_NON_VIDEO_LIBRARY_SOURCE_BYTES = 50 * 1024 * 1024;
const DELETED_MESSAGE = 'The exported file is no longer on this computer. Export it again.';

const recordSchema = z.object({
  id: z.string().regex(LOCAL_EXPORT_ID),
  groupId: z.string().regex(LOCAL_EXPORT_ID),
  fileId: StudioLocalFileIdSchema.refine(id => id.endsWith('.mp4')),
  output: StudioTimelineOutputSchema,
  durationSeconds: z.number().positive(),
  /** What "Save a copy" suggests. */
  fileName: z
    .string()
    .min(1)
    .max(300)
    .regex(/^[^/\\:*?"<>|]+\.mp4$/),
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
    const outputsById = new Map(composition.timeline.outputs.map(output => [output.id, output]));
    const outputs = [...new Set(request.outputIds)].map(id => {
      const output = outputsById.get(id);
      if (!output) throw new LocalExportError('An output size is no longer on this timeline. Pick the sizes again.');
      return output;
    });
    if (outputs.length === 0) throw new LocalExportError('Pick at least one size to export.');
    await this.sweep(scope, productionId);
    this.requireCurrentScope(scope);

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
    for (const entry of batch.exports) this.notify(entry);
    this.queue = this.queue.then(async () => {
      batch.running = this.run(batch);
      try {
        await batch.running;
      } finally {
        this.batches.delete(batch);
      }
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
    this.requireCurrentScope(scope);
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
  async locate(scope: string, productionId: string, exportId: string) {
    const store = this.deps.store(scope);
    const record = (await this.records(store, productionId)).find(candidate => candidate.id === exportId);
    const located = record && (await store.locate(productionId, record.fileId));
    this.requireCurrentScope(scope);
    if (!located) throw new LocalExportError(DELETED_MESSAGE);
    return { path: located.path, size: located.size, fileName: record.fileName };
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
    const { path, size } = await this.locate(scope, productionId, exportId);
    if (target === path) return true;
    const partial = join(dirname(target), `.b4m-export-${randomBytes(16).toString('hex')}.tmp`);
    let partialCreated = false;
    try {
      const source = await openExportSource(path, size);
      try {
        this.requireCurrentScope(scope);
        const output = await open(partial, 'wx', 0o600);
        partialCreated = true;
        await pipeline(source.createReadStream({ autoClose: false }), output.createWriteStream());
      } finally {
        await source.close();
      }
      this.requireCurrentScope(scope);
      await rename(partial, target);
      partialCreated = false;
      return true;
    } catch (error) {
      if (error instanceof LocalExportError) throw error;
      this.deps.warn(`PRODUCTIONS: could not save a copy of an export: ${String(error)}`);
      throw new LocalExportError(
        (error as NodeJS.ErrnoException | null)?.code === 'ENOSPC'
          ? 'There is not enough free space there to save the copy.'
          : 'The copy could not be saved there. Try another folder.'
      );
    } finally {
      if (partialCreated) {
        await rm(partial, { force: true }).catch((error: unknown) =>
          this.deps.warn(`PRODUCTIONS: could not remove a partial export copy: ${String(error)}`)
        );
      }
    }
  }

  private async run(batch: Batch): Promise<void> {
    const { scope, productionId } = batch;
    let work: string | undefined;
    try {
      batch.controller.signal.throwIfAborted();
      const store = this.deps.store(scope);
      work = await store.createExportWorkDirectory(productionId);
      batch.controller.signal.throwIfAborted();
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
    const { timeline, productionId, files, controller } = batch;
    const collected: Sources = { sources: {}, paths: new Map(), variants: new Map() };
    const add = (fileId: string, path: string, size: number, mimeType: string) => {
      const kind = studioFileMediaKind(mimeType);
      if (kind === 'other') throw new LocalExportError('A file on the timeline is not a video, image or sound.');
      collected.sources[fileId] = { kind, mimeType, size };
      collected.paths.set(fileId, path);
    };
    for (const fileId of studioTimelineLocalFileIds(timeline)) {
      controller.signal.throwIfAborted();
      const located = await store.locate(productionId, fileId);
      if (!located) throw new LocalExportError('A clip on the timeline is no longer on this computer.');
      add(fileId, located.path, located.size, located.mimeType);
      if (located.mimeType !== 'video/mp4') continue;
      const variants = await store.variants(productionId, fileId);
      const available: ClipVariants = {};
      for (const ratio of STUDIO_OUTPUT_ASPECT_RATIOS) {
        const id = variants[ratio];
        if (!id || id === fileId) continue;
        controller.signal.throwIfAborted();
        const variant = await store.locate(productionId, id);
        if (variant?.mimeType !== 'video/mp4') continue;
        add(id, variant.path, variant.size, variant.mimeType);
        available[ratio] = id;
      }
      collected.variants.set(fileId, available);
    }
    for (const [index, fileId] of studioTimelineFileIds(timeline).entries()) {
      const path = join(work, `source-${index}`);
      const { size, mimeType } = await this.download(files, fileId, path, controller.signal);
      add(fileId, path, size, mimeType);
    }
    for (const track of timeline.tracks) {
      if (track.kind === 'captions') continue;
      for (const clip of track.clips) {
        if (!STUDIO_TRACK_FILE_KINDS[track.kind].includes(collected.sources[clip.fileId].kind)) {
          throw new LocalExportError('A file on the timeline cannot play on its track.');
        }
      }
    }
    return collected;
  }

  private async download(
    files: LibraryFiles,
    fileId: string,
    path: string,
    signal: AbortSignal
  ): Promise<Pick<ProductionExportSource, 'size' | 'mimeType'>> {
    signal.throwIfAborted();
    try {
      const file = await files.getFile(fileId, signal);
      signal.throwIfAborted();
      if (file.moderation_status === 'blocked') {
        throw new LocalExportError('A Library file on the timeline cannot be downloaded.');
      }
      if (!file.download_url) {
        throw new LocalExportError(
          file.moderation_status === 'pending'
            ? 'A Library file on the timeline is still being saved. Try again in a moment.'
            : 'A Library file on the timeline cannot be downloaded.'
        );
      }
      const mimeType = studioRenderBareMimeType(file.mime_type);
      const kind = studioFileMediaKind(mimeType);
      if (kind === 'other') throw new LocalExportError('A file on the timeline is not a video, image or sound.');
      const maxBytes = kind === 'video' ? MAX_VIDEO_OUTPUT_BYTES : MAX_NON_VIDEO_LIBRARY_SOURCE_BYTES;
      const tooLarge = () => new LocalExportError('A Library file on the timeline is too large to export.');
      if (file.file_size > maxBytes) throw tooLarge();
      const { stream } = await files.openVideoDownload(file.download_url, signal);
      let size = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          if (size > maxBytes) callback(tooLarge());
          else callback(null, chunk);
        },
      });
      await pipeline(stream, limit, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
      if (size === 0) throw new LocalExportError('A Library file on the timeline is empty.');
      return { mimeType, size };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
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
      const outputTimeline = timelineFor(timeline, job.output.aspectRatio, variants);
      const usedFiles = [...studioTimelineLocalFileIds(outputTimeline), ...studioTimelineFileIds(outputTimeline)];
      await this.deps.render({
        job: {
          timeline: outputTimeline,
          output: job.output,
          sources: Object.fromEntries(usedFiles.map(id => [id, sources[id]])),
        },
        paths: new Map(
          usedFiles.flatMap(id => {
            const path = paths.get(id);
            return path ? [[id, path] as const] : [];
          })
        ),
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
      await rm(outputPath, { force: true }).catch((error: unknown) =>
        this.deps.warn(`PRODUCTIONS: could not remove a partial export: ${String(error)}`)
      );
    }
  }

  private fail(entry: LiveExport, error: unknown): void {
    if (!isRenderInFlight(entry.job)) return;
    this.deps.warn(`PRODUCTIONS: a local export failed: ${String(error)}`);
    this.update(entry, { state: 'failed', progress: null, errorMessage: userMessage(error) });
  }

  private update(entry: LiveExport, patch: Partial<ProductionRenderJob>): void {
    entry.job = { ...entry.job, ...patch };
    this.notify(entry);
  }

  private notify(entry: LiveExport): void {
    if (this.deps.currentScope() !== entry.scope) return;
    try {
      this.deps.onChanged({ id: entry.productionId, job: entry.job });
    } catch (error) {
      this.deps.warn(`PRODUCTIONS: could not report the export state: ${String(error)}`);
    }
  }

  private requireCurrentScope(scope: string): void {
    if (this.deps.currentScope() !== scope) throw new LocalExportError('The account changed. Reopen the production.');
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
    try {
      const text = await store.readExports(productionId);
      return text === null ? [] : z.array(recordSchema).parse(JSON.parse(text));
    } catch (error) {
      this.deps.warn(`PRODUCTIONS: could not read the list of local exports: ${String(error)}`);
      throw new LocalExportError('The list of exports on this computer could not be read.');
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
