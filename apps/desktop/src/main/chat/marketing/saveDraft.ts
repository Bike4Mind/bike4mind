import { readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { z } from 'zod';
import {
  PRODUCT_MARKETING_ANGLES,
  STUDIO_COMPOSITION_LIMITS,
  StudioCompositionSourceSchema,
  StudioSocialCopySchema,
  defaultStudioTimeline,
  type ProductMarketingAngle,
  type FileUploadPurpose,
  type StudioCompositionCreateBody,
  type StudioDeliverable,
  type StudioShot,
} from '@bike4mind/common';
import { FileTooLargeError, type FilesApiClient } from '../files/FilesApiClient';
import type { ProductionsClient } from '../productions/ProductionsClient';
import { MAX_UPLOADS_PER_DRAFT, draftAllowed, redoAllowed } from './caps';
import type { MarketingStore } from './MarketingStore';

const MAX_SCENES = 12;
const MAX_SCREENSHOTS_PER_SCENE = 20;
const ASPECTS = ['9:16', '16:9'] as const;
const FULL_COMMIT_SHA = /^[0-9a-fA-F]{40}$/;
const SHORT_SHA_MIN = 7;
const SAVE_ACTION = 'Saving the marketing draft';
const runIdentitySchema = StudioCompositionSourceSchema.pick({ product: true, runId: true });

const draftInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  angle: z.enum(PRODUCT_MARKETING_ANGLES),
  item: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('commit'),
      sha: z
        .string()
        .regex(FULL_COMMIT_SHA)
        .transform(sha => sha.toLowerCase()),
      prNumber: z.number().int().positive().nullable(),
    }),
    z.object({ kind: z.literal('feature'), name: z.string().trim().min(1).max(200) }),
  ]),
  footage: z.enum(['real', 'rebuilt']),
  scenes: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(200),
        voiceLine: z.string().max(STUDIO_COMPOSITION_LIMITS.shotVoiceLineMaxLength).optional(),
        screenshots: z.array(z.string().min(1)).max(MAX_SCREENSHOTS_PER_SCENE),
      })
    )
    .min(1)
    .max(MAX_SCENES),
  cuts: z.array(
    z.object({
      aspect: z.enum(ASPECTS),
      videoPath: z.string().min(1),
      posterPath: z.string().min(1),
      durationMs: z.number().int().positive(),
    })
  ),
  socialCopy: StudioSocialCopySchema.required(),
  brief: z.string().max(4000),
});

export type DraftInput = z.input<typeof draftInputSchema>;

export type SaveDraftDeps = {
  files: Pick<FilesApiClient, 'upload'>;
  productions: Pick<ProductionsClient, 'create' | 'update'>;
  store: Pick<MarketingStore, 'appendDraft' | 'current'>;
  now: () => Date;
  maxDraftsPerDay: number;
};

export type SaveDraftRun = {
  productId: string;
  productName: string;
  runId: string;
  runFolder: string;
  supersedes?: { id: string; depth: number; note: string };
  costCredits?: number;
};

/** A cap or a bad input stopped the save before anything was uploaded or created. */
export class SaveDraftRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SaveDraftRefusedError';
  }
}

/**
 * A cut's video upload was refused or failed, so nothing was created. The rendered files stay in the
 * run folder and the draft itself is kept beside them (`keptAt`, run-relative) for a later save.
 */
export class DraftVideosNotStoredError extends Error {
  constructor(
    detail: string,
    readonly keptAt: string | undefined
  ) {
    super(
      `${SAVE_ACTION} failed: the videos could not be stored (${detail}). The rendered cuts stay in the run folder` +
        `${keptAt ? ` and the draft is kept in ${keptAt}` : ''}; do not retry the save in this run.`
    );
    this.name = 'DraftVideosNotStoredError';
  }
}

const REFUSAL_TEXT = {
  'daily-cap': 'The daily draft cap for this product is reached.',
  'did-you-know-cap': 'This product already has its did-you-know draft for today.',
} as const;

/** The real path of `path`, which must exist and sit inside the real run folder. */
async function pathInside(root: string, path: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw new SaveDraftRefusedError(`Refused: ${basename(path)} does not exist.`);
  }
  if (!real.startsWith(root + sep))
    throw new SaveDraftRefusedError(`Refused: ${basename(path)} is outside the run folder.`);
  return real;
}

function assertAllowed(deps: SaveDraftDeps, run: SaveDraftRun, angle: ProductMarketingAngle): void {
  const ledger = deps.store.current().products[run.productId]?.ledger;
  if (!ledger) throw new SaveDraftRefusedError(`Unknown marketing product: ${run.productId}`);
  // A redo replaces a draft already counted today, so only the redo cap applies to it.
  if (run.supersedes) {
    if (!redoAllowed(run.supersedes.depth)) throw new SaveDraftRefusedError('This draft has reached its redo limit.');
    return;
  }
  const decision = draftAllowed(ledger, deps.now(), angle, deps.maxDraftsPerDay);
  if (!decision.ok) throw new SaveDraftRefusedError(REFUSAL_TEXT[decision.reason]);
}

type ParsedDraft = z.output<typeof draftInputSchema>;

function buildBody(
  input: ParsedDraft,
  run: SaveDraftRun,
  shots: StudioShot[],
  deliverables: StudioDeliverable[]
): StudioCompositionCreateBody {
  return {
    title: input.title,
    template: 'product_story',
    brief: { summary: input.brief },
    shots,
    timeline: defaultStudioTimeline('product_story'),
    review: { status: 'needs_review' },
    source: {
      kind: 'repo',
      product: run.productName,
      ...(input.item.kind === 'commit'
        ? { commitSha: input.item.sha, ...(input.item.prNumber === null ? {} : { prNumber: input.item.prNumber }) }
        : {}),
      angle: input.angle,
      footage: input.footage,
      runId: run.runId,
      ...(run.supersedes ? { supersedes: run.supersedes.id } : {}),
      ...(run.costCredits === undefined ? {} : { costCredits: run.costCredits }),
    },
    deliverables,
    socialCopy: input.socialCopy,
  };
}

/** The error's text without the client's own "<action> failed: " lead, so it can be nested. */
function withoutActionPrefix(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith(`${SAVE_ACTION} failed: `)
    ? message.slice(SAVE_ACTION.length + ' failed: '.length)
    : message;
}

/**
 * Write a draft the server did not take into the run folder, so its copy and cut list survive for a
 * later save. Returns the run-relative path, or undefined when even that write failed (logged).
 */
async function writeUnsavedDraft(
  root: string,
  now: Date,
  run: SaveDraftRun,
  draft: ParsedDraft & { error: string }
): Promise<string | undefined> {
  const name = `unsaved-draft-${now.toISOString().replace(/[:.]/g, '-')}.json`;
  const record = {
    productId: run.productId,
    product: run.productName,
    runId: run.runId,
    ...(run.supersedes ? { supersedes: run.supersedes } : {}),
    failedAt: now.toISOString(),
    draft,
  };
  try {
    await writeFile(join(root, name), `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
    return name;
  } catch (error) {
    console.warn(`MARKETING: could not keep the unsaved draft in the run folder: ${String(error)}`);
    return undefined;
  }
}

/**
 * Uploads a draft's cuts, posters and stills, creates the needs_review product_story Production and
 * records the draft in the ledger. Caps and path/shape checks all run before the first upload; a
 * failed upload or create leaves earlier uploads orphaned (FilesApiClient has no delete) but creates
 * nothing, and keeps the draft as `unsaved-draft-*.json` in the run folder.
 */
export async function saveDraft(
  deps: SaveDraftDeps,
  run: SaveDraftRun,
  rawInput: DraftInput
): Promise<{ productionId: string }> {
  const input = draftInputSchema.parse(rawInput);
  runIdentitySchema.parse({ product: run.productName, runId: run.runId });
  assertAllowed(deps, run, input.angle);

  const aspects = input.cuts.map(cut => cut.aspect);
  if (aspects.length !== ASPECTS.length || !ASPECTS.every(aspect => aspects.includes(aspect))) {
    throw new SaveDraftRefusedError('Refused: a draft needs exactly one 9:16 cut and one 16:9 cut.');
  }
  const uploadCount = input.scenes.reduce((sum, scene) => sum + scene.screenshots.length, 0) + input.cuts.length * 2;
  if (uploadCount > MAX_UPLOADS_PER_DRAFT) {
    throw new SaveDraftRefusedError(
      `Refused: ${uploadCount} files exceeds the ${MAX_UPLOADS_PER_DRAFT}-file limit per draft.`
    );
  }

  const root = await realpath(run.runFolder);
  const scenePaths = await Promise.all(
    input.scenes.map(scene => Promise.all(scene.screenshots.map(path => pathInside(root, path))))
  );
  const cutPaths = await Promise.all(
    input.cuts.map(async cut => ({
      video: await pathInside(root, cut.videoPath),
      poster: await pathInside(root, cut.posterPath),
    }))
  );

  const upload = async (path: string, mimeType: string, purpose?: FileUploadPurpose): Promise<string> => {
    const bytes = await readFile(path);
    const options = { action: SAVE_ACTION, ...(purpose && { purpose }) };
    return (await deps.files.upload(basename(path), mimeType, bytes, options)).id;
  };
  const keepDraft = (error: unknown): Promise<string | undefined> =>
    writeUnsavedDraft(root, deps.now(), run, {
      ...input,
      scenes: input.scenes.map((scene, index) => ({
        ...scene,
        screenshots: (scenePaths[index] ?? []).map(path => relative(root, path)),
      })),
      cuts: input.cuts.map((cut, index) => ({
        ...cut,
        videoPath: relative(root, cutPaths[index]?.video ?? cut.videoPath),
        posterPath: relative(root, cutPaths[index]?.poster ?? cut.posterPath),
      })),
      error: error instanceof Error ? error.message : String(error),
    });

  // The cuts go first: a server that will not store video then refuses before any still is uploaded.
  const videoFileIds: string[] = [];
  for (const paths of cutPaths) {
    try {
      // The server admits an mp4 only as a Studio deliverable.
      videoFileIds.push(await upload(paths.video, 'video/mp4', 'studio_deliverable'));
    } catch (error) {
      const keptAt = await keepDraft(error);
      if (error instanceof FileTooLargeError) throw error;
      throw new DraftVideosNotStoredError(withoutActionPrefix(error), keptAt);
    }
  }

  const shots: StudioShot[] = [];
  const deliverables: StudioDeliverable[] = [];
  let created: { id: string };
  try {
    for (const [index, cut] of input.cuts.entries()) {
      const paths = cutPaths[index];
      const fileId = videoFileIds[index];
      if (!paths || fileId === undefined) continue;
      const posterFileId = await upload(paths.poster, 'image/jpeg');
      deliverables.push({ aspectRatio: cut.aspect, fileId, posterFileId, durationMs: cut.durationMs });
    }
    for (const [index, scene] of input.scenes.entries()) {
      const fileIds: string[] = [];
      for (const path of scenePaths[index] ?? []) fileIds.push(await upload(path, 'image/png'));
      shots.push({
        id: `scene-${index + 1}`,
        title: scene.title,
        ...(scene.voiceLine === undefined ? {} : { voiceLine: scene.voiceLine }),
        fileIds,
        ...(fileIds[0] === undefined ? {} : { chosenFileId: fileIds[0] }),
      });
    }
    created = await deps.productions.create(buildBody(input, run, shots, deliverables));
  } catch (error) {
    await keepDraft(error);
    throw error;
  }

  await deps.store.appendDraft(run.productId, {
    productionId: created.id,
    angle: input.angle,
    savedAt: deps.now().toISOString(),
    chainDepth: (run.supersedes?.depth ?? -1) + 1,
    ...(input.item.kind === 'feature' ? { feature: input.item.name } : { commitSha: input.item.sha }),
  });

  if (run.supersedes) {
    try {
      await deps.productions.update(
        run.supersedes.id,
        { review: { status: 'rejected', note: run.supersedes.note, decidedAt: deps.now() } },
        'Marking the earlier draft as redone'
      );
    } catch (error) {
      console.warn(
        `MARKETING: the new draft ${created.id} is saved but ${run.supersedes.id} could not be marked rejected: ${String(error)}`
      );
    }
  }
  return { productionId: created.id };
}

export type CursorDecisionInput = {
  headSha?: string;
  commitCandidatesNewestFirst: string[];
  savedShas: string[];
  skipped: { ref: string; reason: string }[];
};

/**
 * Where the commit cursor may move after a run. Feature candidates never affect it. The cursor stops
 * short of the oldest commit that was neither saved nor skipped with a reason, so nothing is lost.
 */
export function decideCursor(input: CursorDecisionInput): { cursorSha?: string } {
  const { commitCandidatesNewestFirst: commits } = input;
  if (commits.length === 0) return input.headSha === undefined ? {} : { cursorSha: input.headSha };
  const refs = [
    ...input.savedShas,
    ...input.skipped.filter(entry => entry.reason.trim().length > 0).map(entry => entry.ref),
  ].map(ref => ref.trim().toLowerCase());
  const candidates = commits.map(sha => sha.toLowerCase());
  const matches = (ref: string, candidate: string): boolean =>
    ref === candidate || (/^[0-9a-f]+$/.test(ref) && ref.length >= SHORT_SHA_MIN && candidate.startsWith(ref));
  // A short ref that fits more than one candidate proves nothing about either, so it counts for none.
  const handled = new Set<string>();
  for (const ref of refs) {
    const hits = candidates.filter(candidate => matches(ref, candidate));
    if (hits.length === 1 && hits[0] !== undefined) handled.add(hits[0]);
  }
  let cursorSha: string | undefined;
  for (let index = commits.length - 1; index >= 0; index--) {
    const sha = commits[index];
    if (sha === undefined || !handled.has(sha.toLowerCase())) break;
    cursorSha = sha;
  }
  return cursorSha === undefined ? {} : { cursorSha };
}
