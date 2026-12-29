import { z } from 'zod';
import {
  STUDIO_COMPOSITION_TEMPLATES,
  STUDIO_OUTPUT_ASPECT_RATIOS,
  STUDIO_SHORT_FILM_LENGTHS_MS,
  DirectorStepsSchema,
  StudioBrandKitSchema,
  StudioCompositionBriefSchema,
  type DirectorSteps,
  type GenerationJobState,
  type StudioBrandKit,
  type StudioCompositionBrief,
  type StudioCompositionTemplate,
  type StudioOutputAspectRatio,
} from '@bike4mind/common';
import type { ByAspectRatio } from './clipVariants';
import { PRODUCTION_TEMPLATE_IDS, type ProductionTemplateId } from './productionTemplates';
import {
  ProductionActionSchema,
  STUDIO_COMPOSITION_LIMITS,
  StudioCompositionCreateInputSchema,
  StudioLocalFileIdSchema,
  StudioShotSchema,
  StudioTimelineSchema,
  type ProductionActionResponse,
  type SpeechWordTiming,
  type StudioCompositionResponse,
  type StudioFileMediaKind,
} from '@bike4mind/common';
import type { DirectLocalSteps, DirectPricing, DirectStepModes } from './directSteps';

/**
 * The Studio place's Productions tab: the account's Studio compositions, read and edited over
 * `/api/studio/compositions*` with the desktop bearer token (those routes are `jwtOnly`, so the
 * device-flow token passes; ownership is enforced server-side). Main validates every response
 * with the shared `@bike4mind/common` schemas and hands the renderer the small view models below.
 */

/** Composition and FabFile ids are Mongo ObjectIds. */
export const productionIdSchema = z.string().regex(/^[a-f0-9]{24}$/);

/** Timeline track, clip and output ids, as `StudioTimelineSchema` allows them. */
const timelineIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

export const productionsListRequestSchema = z.object({ skip: z.number().int().min(0).max(10_000).optional() }).strict();
export type ProductionsListRequest = z.infer<typeof productionsListRequestSchema>;

export const productionRefSchema = z.object({ id: productionIdSchema }).strict();
export type ProductionRef = z.infer<typeof productionRefSchema>;

/** A short film's chosen length and output sizes; main builds its starting timeline from them. */
export const productionSizingSchema = z
  .object({
    durationMs: z
      .number()
      .int()
      .refine(ms => (STUDIO_SHORT_FILM_LENGTHS_MS as readonly number[]).includes(ms)),
    aspects: z
      .array(z.enum(STUDIO_OUTPUT_ASPECT_RATIOS))
      .min(1)
      .max(STUDIO_OUTPUT_ASPECT_RATIOS.length)
      .refine(aspects => new Set(aspects).size === aspects.length),
  })
  .strict();
export type ProductionSizing = z.infer<typeof productionSizingSchema>;

export const productionCreateSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    template: z.enum(STUDIO_COMPOSITION_TEMPLATES),
    brief: StudioCompositionBriefSchema.optional(),
    sizing: productionSizingSchema.optional(),
  })
  .strict();
export type ProductionCreate = z.infer<typeof productionCreateSchema>;

export const productionRenameSchema = z
  .object({ id: productionIdSchema, title: z.string().trim().min(1).max(200) })
  .strict();
export type ProductionRename = z.infer<typeof productionRenameSchema>;

export const productionReorderSchema = z
  .object({
    id: productionIdSchema,
    trackId: timelineIdSchema,
    /** Every clip id on the track, in the new order. */
    clipIds: z.array(timelineIdSchema).min(1).max(500),
  })
  .strict();
export type ProductionReorder = z.infer<typeof productionReorderSchema>;

export const productionRenderRequestSchema = z
  .object({
    id: productionIdSchema,
    outputIds: z.array(timelineIdSchema).min(1).max(8),
    // The user was told this export is free, so main refuses it if the timeline no longer renders here.
    local: z.boolean().optional(),
  })
  .strict();
export type ProductionRenderRequest = z.infer<typeof productionRenderRequestSchema>;

export const LOCAL_EXPORT_ID = /^export_[a-f0-9]{32}$/;

export const missingLocalClipsMessage = (labels: readonly string[]): string =>
  `Not on this computer: ${labels.join(', ')}. Export from the computer that made them, or generate them again here.`;

/** One export made on this computer. */
export const productionLocalExportRefSchema = z
  .object({ id: productionIdSchema, exportId: z.string().regex(LOCAL_EXPORT_ID) })
  .strict();
export type ProductionLocalExportRef = z.infer<typeof productionLocalExportRefSchema>;

export const productionFileRefSchema = z.object({ fileId: productionIdSchema }).strict();
export type ProductionFileRef = z.infer<typeof productionFileRefSchema>;

/** A take or clip source to preview: a Library file, or a local file of `productionId` (StudioLocalFileIdSchema). */
export const productionAssetRefSchema = z
  .object({
    fileId: z.union([productionIdSchema, StudioLocalFileIdSchema]),
    productionId: productionIdSchema.optional(),
  })
  .strict();
export type ProductionAssetRef = z.infer<typeof productionAssetRefSchema>;

export interface ProductionSummary {
  id: string;
  title: string;
  template: StudioCompositionTemplate;
  /** ISO 8601. */
  updatedAt: string;
}

export interface ProductionsPage {
  items: ProductionSummary[];
  /** The `skip` of the next page, or null once a short page says the list is exhausted. */
  nextSkip: number | null;
}

export interface ProductionClip {
  id: string;
  /** The shot this clip was cut from, else "Clip N" numbered by clip id, so it stays with the clip when moved. */
  label: string;
  startMs: number;
  durationMs: number;
  /** Kept only on the computer that made it. */
  localOnly?: boolean;
}

export interface ProductionVideoTrack {
  id: string;
  enabled: boolean;
  /** Sorted by start time. */
  clips: ProductionClip[];
}

export interface ProductionOutput {
  id: string;
  aspectRatio: StudioOutputAspectRatio;
  width: number;
  height: number;
}

export interface ProductionDetail extends ProductionSummary {
  durationMs: number;
  outputs: ProductionOutput[];
  videoTracks: ProductionVideoTrack[];
  /** Voice, music, sfx and caption clips, which this tab shows only as a count. */
  otherClipCount: number;
  /** Labels of the enabled clips kept only on the computer that made them; with any, exports are made there too. */
  localOnlyClips: string[];
  /** The `localOnlyClips` whose file is not on this computer, each label once. */
  missingLocalClips?: string[];
  brief: StudioCompositionBrief;
  brandKit: StudioBrandKit;
}

export interface ProductionRenderJob {
  id: string;
  groupId: string;
  state: GenerationJobState;
  /** 0..1 while running; null when the worker has not reported. */
  progress: number | null;
  output: ProductionOutput;
  errorMessage: string | null;
  /** Made on this computer, with no charge and no upload. `url` plays the finished file; null once it was deleted. */
  local?: { url: string | null };
  /** The finished MP4's FabFile, once stored; always null for a local export. */
  fileId: string | null;
  durationSeconds: number | null;
  /** ISO 8601. */
  createdAt: string;
}

export interface ProductionMedia {
  /** A `b4m-media:` URL; the renderer's CSP admits no remote origin. */
  url: string;
  mimeType: string;
}

/**
 * Why a call failed, as the tab acts on it:
 * - `not-enabled`: the Productions rollout gate refused the account (403 FEATURE_DISABLED).
 * - `not-found`: missing, or another user's (the server answers both with 404).
 * - `not-ready`: a finished render's file is not downloadable yet; ask again shortly.
 */
export type ProductionsErrorKind = 'signed-out' | 'not-enabled' | 'not-found' | 'not-ready' | 'failed';

export type ProductionsResult<T> =
  { ok: true; value: T } | { ok: false; error: { kind: ProductionsErrorKind; message: string } };

export interface ProductionsApi extends ProductionsPlanningApi {
  list(request: ProductionsListRequest): Promise<ProductionsResult<ProductionsPage>>;
  get(ref: ProductionRef): Promise<ProductionsResult<ProductionDetail>>;
  /** Starts a production from the template's defaults. */
  create(request: ProductionCreate): Promise<ProductionsResult<ProductionDetail>>;
  /** Deletes the production; the Library files it uses are kept. */
  remove(ref: ProductionRef): Promise<ProductionsResult<ProductionRef>>;
  /** A still image for the list row, or null when the production has none. Cached for the app run. */
  poster(ref: ProductionRef): Promise<ProductionsResult<ProductionMedia | null>>;
  rename(request: ProductionRename): Promise<ProductionsResult<ProductionDetail>>;
  /** Re-reads the production, puts the track's clips in this order back to back, and saves the timeline. */
  reorder(request: ProductionReorder): Promise<ProductionsResult<ProductionDetail>>;
  /** The production's recent render jobs, newest first. */
  renders(ref: ProductionRef): Promise<ProductionsResult<ProductionRenderJob[]>>;
  /**
   * Start one render job per output. A timeline that uses media kept on this computer renders here, free; any other
   * renders on the server, billed to the payer picked in the account switcher.
   */
  render(request: ProductionRenderRequest): Promise<ProductionsResult<ProductionRenderJob[]>>;
  /** Download a finished render into the media folder (cached for the app run). */
  media(ref: ProductionFileRef): Promise<ProductionsResult<ProductionMedia>>;
  /** Downloads a finished render if needed and shows it in the file manager. */
  reveal(ref: ProductionFileRef): Promise<ProductionsResult<null>>;
  cancelLocalExport?(ref: ProductionLocalExportRef): Promise<ProductionsResult<null>>;
  revealLocalExport?(ref: ProductionLocalExportRef): Promise<ProductionsResult<null>>;
  /** Copies the export to where the user picks; false when they cancel the dialog. */
  saveLocalExport?(ref: ProductionLocalExportRef): Promise<ProductionsResult<boolean>>;
  /** A local export progressed or ended; returns the unsubscribe. */
  onLocalExportChanged?(listener: (event: ProductionLocalExportEvent) => void): () => void;
}

export interface ProductionLocalExportEvent {
  /** The production. */
  id: string;
  job: ProductionRenderJob;
}

export const RENDER_IN_FLIGHT_STATES: readonly GenerationJobState[] = ['pending', 'running', 'storing'];

export const isRenderInFlight = (job: Pick<ProductionRenderJob, 'state'>): boolean =>
  RENDER_IN_FLIGHT_STATES.includes(job.state);

// Direct (the AI director); see DirectButton.tsx and main/chat/productions/registerDirect.ts.
const directStepModeSchema = z.enum(['local', 'cloud']).optional();
export const directStepModesSchema = z
  .object({
    images: directStepModeSchema,
    clips: directStepModeSchema,
    voiceover: directStepModeSchema,
    music: directStepModeSchema,
    soundEffects: directStepModeSchema,
  })
  .strict();

export const DIRECT_CONTEXT_IMAGE_LIMIT = STUDIO_COMPOSITION_LIMITS.brandProductFilesMax;
export const DIRECT_CONTEXT_DOCUMENT_LIMIT = 50;

/** A product context file as remembered on this computer. */
export const productionContextFileSchema = z
  .object({
    fileId: productionIdSchema,
    name: z.string().max(500),
    image: z.boolean(),
    /** Already put in the brand kit, so dropping it from there drops it here too. */
    saved: z.boolean().optional(),
  })
  .strict();
export type ProductionContextFile = z.infer<typeof productionContextFileSchema>;

/** A change to the Direct fields made outside a run; only what is present is saved. */
export const productionDirectSaveSchema = z
  .object({
    id: productionIdSchema,
    brief: z.string().trim().max(STUDIO_COMPOSITION_LIMITS.briefSummaryMaxLength).optional(),
    steps: DirectorStepsSchema.optional(),
    modes: directStepModesSchema.optional(),
    voice: z
      .string()
      .regex(/^[a-z]{2}_[a-z0-9]+$/)
      .optional(),
    files: z
      .array(productionContextFileSchema)
      .max(DIRECT_CONTEXT_IMAGE_LIMIT + DIRECT_CONTEXT_DOCUMENT_LIMIT)
      .optional(),
    removeProductId: productionIdSchema.optional(),
    /** Null clears the saved look. */
    look: z.enum(PRODUCTION_TEMPLATE_IDS).nullable().optional(),
  })
  .strict();
export type ProductionDirectSave = z.infer<typeof productionDirectSaveSchema>;

export const productionDirectRequestSchema = z
  .object({
    id: productionIdSchema,
    brief: z.string().trim().min(1).max(STUDIO_COMPOSITION_LIMITS.briefSummaryMaxLength),
    steps: DirectorStepsSchema.optional(),
    productFileId: productionIdSchema.optional(),
    /** Saved on this computer for the production; absent leaves the saved choice alone. */
    modes: directStepModesSchema.optional(),
    /** The Kokoro voice for a local voiceover, saved on this computer for the production. */
    voice: z
      .string()
      .regex(/^[a-z]{2}_[a-z0-9]+$/)
      .optional(),
    productFileIds: z.array(productionIdSchema).max(DIRECT_CONTEXT_IMAGE_LIMIT).optional(),
    contextFileIds: z.array(productionIdSchema).max(DIRECT_CONTEXT_DOCUMENT_LIMIT).optional(),
    /** The look every shot is made in, saved on this computer for the production; absent keeps the saved one. */
    look: z.enum(PRODUCTION_TEMPLATE_IDS).optional(),
  })
  .strict();
export type ProductionDirectRequest = z.infer<typeof productionDirectRequestSchema>;

export interface DirectedSessionRef {
  sessionId: string;
  title: string;
}

export interface ProductionDirectState {
  /** The newest unarchived session already directing this production, to offer to continue. */
  session: DirectedSessionRef | null;
  /** The saved brief, to start the dialog from. */
  brief: string;
  template: StudioCompositionTemplate;
  durationMs?: number;
  /** The saved step choices; an unset step is on. */
  steps: DirectorSteps;
  pricing: DirectPricing;
  /** How the dialog names the key-frame backend local mode would use; null or absent when none is usable. */
  localImageBackend?: string | null;
  /** The saved local/cloud choice per step; an unset step runs in the cloud. */
  modes?: DirectStepModes;
  /** The saved Kokoro voice for a local voiceover. */
  voice?: string;
  /** The saved look; absent when none was chosen. */
  look?: ProductionTemplateId;
  /** Product images saved on the production, from the brand kit and the brief. */
  productFileIds?: string[];
  /** The product context files remembered on this computer. */
  files?: ProductionContextFile[];
  /** Which steps can run on this computer; absent when the build cannot tell, which offers no local choice. */
  local?: DirectLocalSteps;
}

export interface ProductionDirectStart {
  sessionId: string;
  /** The first turn to send, built as the web Direct launch builds it. */
  prompt: string;
}

export interface ProductionDirectApi {
  state(ref: ProductionRef): Promise<ProductionsResult<ProductionDirectState>>;
  start(request: ProductionDirectRequest): Promise<ProductionsResult<ProductionDirectStart>>;
  save(request: ProductionDirectSave): Promise<ProductionsResult<null>>;
}

// Brief, brand kit and the Library image picker.

export const productionBriefUpdateSchema = z
  .object({ id: productionIdSchema, brief: StudioCompositionBriefSchema })
  .strict();
export type ProductionBriefUpdate = z.infer<typeof productionBriefUpdateSchema>;

export const productionBrandKitUpdateSchema = z
  .object({ id: productionIdSchema, brandKit: StudioBrandKitSchema })
  .strict();
export type ProductionBrandKitUpdate = z.infer<typeof productionBrandKitUpdateSchema>;

export const productionLibraryImagesRequestSchema = z
  .object({ query: z.string().trim().min(1).max(200).optional() })
  .strict();
export type ProductionLibraryImagesRequest = z.infer<typeof productionLibraryImagesRequestSchema>;

export interface ProductionLibraryImage {
  id: string;
  fileName: string;
  /** ISO 8601. */
  createdAt: string;
}

export interface ProductionsPlanningApi {
  /** Saves the whole brief (PATCH replaces it). */
  updateBrief(request: ProductionBriefUpdate): Promise<ProductionsResult<ProductionDetail>>;
  /** Saves the whole brand kit (PATCH replaces it). */
  updateBrandKit(request: ProductionBrandKitUpdate): Promise<ProductionsResult<ProductionDetail>>;
  /** The account's Library images, best matches first when `query` is set. */
  libraryImages(request: ProductionLibraryImagesRequest): Promise<ProductionsResult<ProductionLibraryImage[]>>;
  /** A Library image's local copy, or null while it is not downloadable. Cached for the app run. */
  image(ref: ProductionFileRef): Promise<ProductionsResult<ProductionMedia | null>>;
  /** Picks a PNG, JPEG or WebP in the native dialog and uploads it to Files; null when cancelled. */
  uploadImage?(): Promise<ProductionsResult<ProductionUploadedImage | null>>;
  /**
   * Product context: with no `paths` opens one native dialog for files and folders, else adds the dropped paths.
   * Files upload to Files; a folder becomes the production's linked folder. Null when the dialog is cancelled.
   */
  addContext?(request: ProductionContextRequest): Promise<ProductionsResult<ProductionContextAdded | null>>;
  /** Unlinks the production's linked folder. */
  clearLinkedFolder?(ref: ProductionRef): Promise<ProductionsResult<null>>;
  /** The production's linked folder, or null. */
  linkedFolder?(ref: ProductionRef): Promise<ProductionsResult<string | null>>;
  /** What the local scan of the linked folder found, for the user to review; null when no folder is linked. */
  projectScan?(ref: ProductionRef): Promise<ProductionsResult<ProductionProjectScan | null>>;
  /** Saves the reviewed scan into the brand kit, uploading the logo and page screenshots it asks for. */
  importProject?(request: ProductionProjectImport): Promise<ProductionsResult<ProductionProjectImported>>;
  /** The project screenshots uploaded for this production, best first. */
  projectScreens?(ref: ProductionRef): Promise<ProductionsResult<string[]>>;
}

export interface ProductionProjectScan {
  name?: string;
  tagline?: string;
  summary?: string;
  copy: string[];
  /** #RRGGBB. */
  colors: string[];
  fontFamily?: string;
  /** The logo's file name, when the folder has one. */
  logoName?: string;
  /** Whether a static page was found to screenshot. */
  hasPage: boolean;
  /** Screenshot images found in the folder, used when there is no page to capture. */
  screenNames?: string[];
}

export const productionProjectImportSchema = z
  .object({
    id: productionIdSchema,
    colors: z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/)).max(STUDIO_COMPOSITION_LIMITS.brandColorsMax),
    fontFamily: z.string().trim().min(1).max(100).optional(),
    logo: z.boolean(),
    screenshots: z.boolean(),
  })
  .strict();
export type ProductionProjectImport = z.infer<typeof productionProjectImportSchema>;

export interface ProductionProjectImported {
  screenFileIds: string[];
  logoFileId: string | null;
  /** Why a screenshot or the logo was left out, one line each. */
  skipped: string[];
  detail: ProductionDetail;
}

export const productionContextRequestSchema = z
  .object({
    id: productionIdSchema,
    paths: z.array(z.string().min(1).max(4096)).max(50, 'Add up to 50 files or folders at a time.').optional(),
  })
  .strict();
export type ProductionContextRequest = z.infer<typeof productionContextRequestSchema>;

export interface ProductionContextAdded {
  files: Array<{ fileId: string; name: string; image: boolean }>;
  /** The folder now linked to the production, when one was picked. */
  folder: string | null;
  skipped: Array<{ name: string; reason: string }>;
}

export interface ProductionUploadedImage {
  fileId: string;
  name: string;
}

/* --- Shots board and timeline editing --- */

export const productionSaveTimelineSchema = z
  .object({ id: productionIdSchema, timeline: StudioTimelineSchema })
  .strict();
export type ProductionSaveTimeline = z.infer<typeof productionSaveTimelineSchema>;

export const productionSaveShotsSchema = z
  .object({ id: productionIdSchema, shots: z.array(StudioShotSchema).max(STUDIO_COMPOSITION_LIMITS.shotsMax) })
  .strict();
export type ProductionSaveShots = z.infer<typeof productionSaveShotsSchema>;

export const productionActionRequestSchema = z
  .object({ id: productionIdSchema, action: ProductionActionSchema, runId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/) })
  .strict();
export type ProductionActionCall = z.infer<typeof productionActionRequestSchema>;

export const productionVariationSchema = z
  .object({
    body: StudioCompositionCreateInputSchema,
    // The production copied from, so the copy gets its own copies of the source's local files.
    fromId: productionIdSchema.optional(),
  })
  .strict();
export type ProductionVariation = z.input<typeof productionVariationSchema>;

/** The full production the editor works on; dates as ISO 8601 so it crosses IPC as plain data. */
export type ProductionEditorState = Omit<StudioCompositionResponse, 'createdAt' | 'updatedAt'> & {
  createdAt: string;
  updatedAt: string;
};

export interface ProductionAsset {
  id: string;
  fileName: string;
  mimeType: string;
  mediaKind: StudioFileMediaKind;
  /**
   * A `b4m-media:` or `b4m-production-media:` URL, or null when it cannot be previewed: blocked, not a playable
   * type, over the size cap, or a local file that is not on this computer.
   */
  url: string | null;
  /** Kept only on the computer that generated it, never uploaded. */
  localOnly?: boolean;
  /** URLs of the same local clip laid out for other aspect ratios. */
  variants?: ByAspectRatio<string>;
}

export interface ProductionSpeechScript {
  text: string;
  truncated: boolean;
  wordTimings?: SpeechWordTiming[];
  durationMs?: number;
}

export interface ProductionsEditingApi {
  editor(ref: ProductionRef): Promise<ProductionsResult<ProductionEditorState>>;
  /** PATCH replaces the stored timeline whole with this one. */
  saveTimeline(request: ProductionSaveTimeline): Promise<ProductionsResult<ProductionEditorState>>;
  saveShots(request: ProductionSaveShots): Promise<ProductionsResult<ProductionEditorState>>;
  /** One call of a one-click AI action; `pending` means call again with the same runId. */
  action(request: ProductionActionCall): Promise<ProductionsResult<ProductionActionResponse>>;
  /** Creates the hook-variation copy and answers with it. */
  variation(request: ProductionVariation): Promise<ProductionsResult<ProductionDetail>>;
  /** A Library file a clip or take uses, cached locally for preview (for the app run). */
  asset(ref: ProductionAssetRef): Promise<ProductionsResult<ProductionAsset>>;
  speechScript(ref: ProductionFileRef): Promise<ProductionsResult<ProductionSpeechScript | null>>;
  /** A director tool call changed a production outside the editor; returns the unsubscribe. */
  onChanged?(listener: (event: ProductionChangedEvent) => void): () => void;
}

export interface ProductionChangedEvent {
  id: string;
}
