import { createHash } from 'node:crypto';
import {
  DIRECTOR_MAX_SHOTS,
  STUDIO_COMPOSITION_LIMITS,
  STUDIO_TIMELINE_LIMITS,
  directorStepOn,
  isStudioLocalFileId,
  withDirectorProduct,
  type DirectorOptionalStep,
  type ProductionAction,
  type StudioCompositionUpdateInput,
  type StudioShot,
} from '@bike4mind/common';
import {
  DEFAULT_SHOT_DURATION_MS,
  DIRECTOR_TRACK_IDS,
  buildCaptionClips,
  buildVideoClips,
  directorClips,
  keptMusic,
  layoutShots,
  shotPicture,
  withDirectorTracks,
} from './productionLayout';
import type { ProductionRead } from '../productions/ProductionsClient';
import type { LocalProductionContext } from '../productions/localGeneration/localContext';
import { aspectsOf, localAudio, localClip, localStep, localTake, runsHere, takesHere } from './productionLocal';
import type { ApprovalPrompt, ToolContext, ToolDefinition } from './types';

/**
 * The director's production tools, by the names and contracts of the server's (DIRECTOR_TOOLS in
 * @bike4mind/common, implementations in b4m-core/services/src/llm/tools/implementation/production).
 *
 * Storyboard and assemble only read and rewrite the production, so they run here over its REST routes. Making
 * takes, clips and audio needs the server's job services, so those two run through the production actions route
 * (POST /api/studio/compositions/:id/actions), one shot or audio part per action. Both spend credits and declare
 * approval, the way the media tools do.
 */

export type ProductionComposition = ProductionRead;

/** What the production tools reach the server through; bound to the directed session's production. */
export interface ProductionToolContext {
  compositionId: string;
  client: {
    get(id: string): Promise<ProductionComposition>;
    updateContent(
      id: string,
      patch: Partial<StudioCompositionUpdateInput>,
      action: string
    ): Promise<ProductionComposition>;
    runAction(
      id: string,
      request: { action: ProductionAction; runId: string }
    ): Promise<{ status: 'done' | 'pending'; message?: string }>;
  };
  /** ms. How long one tool call keeps calling an action back before reporting it pending. */
  waitMs?: number;
  /** ms between calls while an action answers pending. */
  pollMs?: number;
  /** The director saved a brief with its shots, so they belong to it and the next Direct run must not replace them. */
  briefSaved?(summary: string): Promise<void>;
  /** Set when some step of this production runs on this computer; those steps skip runAction and the card. */
  local?: LocalProductionContext;
}

// Long enough for a batch of clips, so one director turn runs storyboard to assemble without a string of re-calls
// (identical re-calls in a row read as a stalled turn).
const DEFAULT_WAIT_MS = 15 * 60_000;
const DEFAULT_POLL_MS = 3_000;

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });
const limits = STUDIO_COMPOSITION_LIMITS;

class ProductionToolError extends Error {}

function requireProduction(input: Record<string, unknown>, context: ToolContext): ProductionToolContext {
  const production = context.production;
  if (!production) {
    throw new ProductionToolError('the production tools are only available in a conversation started with Direct.');
  }
  const named = input.compositionId;
  if (typeof named === 'string' && named.toLowerCase() !== production.compositionId) {
    throw new ProductionToolError(
      `this conversation directs production ${production.compositionId}; use that id, not ${named}.`
    );
  }
  return production;
}

async function reported(run: () => Promise<string>): Promise<string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProductionToolError) return `Error: ${error.message}`;
    throw error;
  }
}

/** Waiting on server jobs is not the agent working, so it does not count toward the turn's time budget. */
async function waitingOnJobs(context: ToolContext, run: () => Promise<string>): Promise<string> {
  const resume = context.pauseTurnClock?.();
  try {
    return await reported(run);
  } finally {
    resume?.();
  }
}

const optionalBoolean = (input: Record<string, unknown>, key: string): boolean | undefined =>
  typeof input[key] === 'boolean' ? (input[key] as boolean) : undefined;

const optionalText = (input: Record<string, unknown>, key: string): string | undefined => {
  const value = input[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
};

const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : undefined;

const COMPOSITION_ID = {
  type: 'string',
  description: 'The production (composition) id, from the context that started this run.',
};

// ---- production_storyboard ----

interface ShotArg {
  keep?: string;
  title?: string;
  intent?: string;
  prompt?: string;
  durationSeconds?: number;
  voiceLine?: string;
  characters?: string[];
}

function readShots(value: unknown): ShotArg[] {
  if (!Array.isArray(value) || value.length === 0) throw new ProductionToolError('shots must list at least one shot.');
  if (value.length > DIRECTOR_MAX_SHOTS) {
    throw new ProductionToolError(`one storyboard takes at most ${DIRECTOR_MAX_SHOTS} shots.`);
  }
  return value.map((raw, index) => {
    if (typeof raw !== 'object' || raw === null) throw new ProductionToolError(`shot ${index + 1} is not an object.`);
    const shot = raw as Record<string, unknown>;
    const seconds = shot.durationSeconds;
    if (seconds !== undefined && (typeof seconds !== 'number' || seconds < 1 || seconds > 30)) {
      throw new ProductionToolError(`shot ${index + 1}: durationSeconds must be between 1 and 30.`);
    }
    const text = (key: string, max: number): string | undefined => {
      const entry = shot[key];
      if (entry === undefined) return undefined;
      if (typeof entry !== 'string') throw new ProductionToolError(`shot ${index + 1}: ${key} must be text.`);
      return entry.trim().slice(0, max);
    };
    return {
      ...(typeof shot.keep === 'string' && shot.keep ? { keep: shot.keep } : {}),
      ...(text('title', limits.shotTitleMaxLength) ? { title: text('title', limits.shotTitleMaxLength) } : {}),
      ...(text('intent', limits.shotIntentMaxLength) ? { intent: text('intent', limits.shotIntentMaxLength) } : {}),
      ...(text('prompt', limits.shotPromptMaxLength) ? { prompt: text('prompt', limits.shotPromptMaxLength) } : {}),
      ...(typeof seconds === 'number' ? { durationSeconds: seconds } : {}),
      ...(text('voiceLine', limits.shotVoiceLineMaxLength) !== undefined
        ? { voiceLine: text('voiceLine', limits.shotVoiceLineMaxLength) }
        : {}),
      ...(stringList(shot.characters) ? { characters: stringList(shot.characters) } : {}),
    };
  });
}

type Resolved = { shot: Omit<StudioShot, 'id' | 'fileIds'>; source?: StudioShot };

function resolveCharacters(names: readonly string[], composition: ProductionComposition): string[] {
  const kit = composition.brandKit.characters;
  return [
    ...new Set(
      names.map(name => {
        const wanted = name.toLowerCase();
        const match =
          kit.find(character => character.id.toLowerCase() === wanted) ??
          kit.find(character => character.name.toLowerCase() === wanted);
        if (!match) {
          throw new ProductionToolError(
            `"${name}" is not a saved character of this production; its characters are ${
              kit.map(character => `"${character.name}"`).join(', ') || 'none'
            }.`
          );
        }
        return match.id;
      })
    ),
  ];
}

function resolveShot(arg: ShotArg, composition: ProductionComposition): Resolved {
  const current = composition.shots;
  const source = arg.keep ? current.find(shot => shot.id === arg.keep) : undefined;
  if (arg.keep && !source) {
    throw new ProductionToolError(
      `there is no current shot with id ${arg.keep} to keep; the current shots are ${
        current.map(shot => shot.id).join(', ') || 'none'
      }.`
    );
  }
  if (source && arg.prompt) {
    throw new ProductionToolError(`${source.id} has keep and a prompt; pass one or the other.`);
  }
  const prompt = source ? source.prompt : arg.prompt;
  const title = arg.title ?? source?.title;
  const durationMs =
    arg.durationSeconds !== undefined
      ? Math.round(arg.durationSeconds * 1000)
      : source
        ? (source.durationMs ?? DEFAULT_SHOT_DURATION_MS)
        : undefined;
  if (!title || durationMs === undefined || (!source && !prompt)) {
    throw new ProductionToolError(
      'a new shot needs a title, a prompt and durationSeconds; to carry one over, pass keep.'
    );
  }
  if (!source && prompt && !/\s/.test(prompt)) {
    throw new ProductionToolError(`"${prompt}" is not an image prompt. To keep a current shot, pass keep with its id.`);
  }
  const voiceLine = arg.voiceLine ?? source?.voiceLine;
  const intent = arg.intent ?? source?.intent;
  const characterIds = arg.characters ? resolveCharacters(arg.characters, composition) : source?.characterIds;
  return {
    shot: {
      title,
      ...(intent ? { intent } : {}),
      ...(prompt ? { prompt } : {}),
      durationMs,
      ...(voiceLine ? { voiceLine } : {}),
      ...(characterIds && characterIds.length > 0 ? { characterIds } : {}),
    },
    ...(source ? { source } : {}),
  };
}

const normalized = (text: string | undefined): string => (text ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

const spoken = (line: string | undefined): string =>
  (line ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}']+/gu, ' ')
    .trim();

function linesDropped(current: readonly StudioShot[], next: readonly Resolved[]): string[] {
  const said = ` ${next
    .map(({ shot }) => spoken(shot.voiceLine))
    .filter(Boolean)
    .join(' ')} `;
  return current.flatMap(shot => {
    const words = spoken(shot.voiceLine);
    return words && !said.includes(` ${words} `) ? [shot.voiceLine ?? ''] : [];
  });
}

/** A shot with an unchanged prompt keeps its takes; its clip stays only while the shot is no longer. */
function withTakes(shot: StudioShot, previous: StudioShot | undefined, isSource: boolean): StudioShot {
  if (!previous || previous.fileIds.length === 0) return shot;
  if (!isSource && normalized(previous.prompt) !== normalized(shot.prompt)) return shot;
  const keepClip = previous.clipFileId !== undefined && (shot.durationMs ?? 0) <= (previous.durationMs ?? 0);
  return {
    ...shot,
    fileIds: previous.fileIds,
    ...(previous.chosenFileId ? { chosenFileId: previous.chosenFileId } : {}),
    ...(keepClip ? { clipFileId: previous.clipFileId } : {}),
  };
}

function previousShot(current: readonly StudioShot[], prompt: string | undefined, index: number) {
  const at = current[index];
  if (at && normalized(at.prompt) === normalized(prompt)) return at;
  return current.find(shot => normalized(shot.prompt) === normalized(prompt));
}

async function storyboard(input: Record<string, unknown>, production: ProductionToolContext): Promise<string> {
  const { client, compositionId } = production;
  const args = readShots(input.shots);
  const rewriteLines = optionalBoolean(input, 'rewriteLines') === true;
  const replace = optionalBoolean(input, 'replace') === true;
  const current = await client.get(compositionId);
  const keeps = args.flatMap(shot => (shot.keep ? [shot.keep] : []));
  const twice = keeps.find((id, index) => keeps.indexOf(id) !== index);
  if (twice) throw new ProductionToolError(`${twice} is kept twice; keep each shot once.`);
  const resolved = args.map(arg => resolveShot(arg, current));
  const dropped = linesDropped(current.shots, resolved);
  if (!rewriteLines && dropped.length > 0) {
    throw new ProductionToolError(
      `this storyboard no longer says these current voice lines word for word: ${dropped
        .map(line => `"${line}"`)
        .join(', ')}. Keep every line the user did not ask to change; if they asked to reword or remove them, ` +
        'or to rewrite the piece for a new brief, pass rewriteLines: true.'
    );
  }
  const totalMs = resolved.reduce((sum, { shot }) => sum + (shot.durationMs ?? 0), 0);
  if (totalMs > STUDIO_TIMELINE_LIMITS.maxDurationMs) {
    throw new ProductionToolError('the shots run longer than a production can.');
  }
  const shots = resolved.map(({ shot, source }, index) =>
    withTakes(
      { id: `shot-${index + 1}`, ...shot, fileIds: [] },
      source ?? previousShot(current.shots, shot.prompt, index),
      source !== undefined
    )
  );
  const keptFiles = new Set(shots.flatMap(shot => shot.fileIds));
  const lost = current.shots
    .filter(shot => shot.fileIds.length > 0 && !shot.fileIds.every(fileId => keptFiles.has(fileId)))
    .map(shot => shot.id);
  if (!replace && lost.length > 0) {
    throw new ProductionToolError(
      `this storyboard changes or removes the prompts of ${lost.join(', ')}, which already have takes. Pass keep ` +
        'with their ids to keep their takes, or ask the user before replacing them and pass replace: true.'
    );
  }
  const brief = optionalText(input, 'brief');
  const product = optionalText(input, 'productFileId')?.toLowerCase();
  const products = current.brandKit.productFileIds;
  const directorIds = new Set<string>(Object.values(DIRECTOR_TRACK_IDS));
  const staleCut = current.timeline.tracks.some(track => directorIds.has(track.id) && track.clips.length > 0);
  await client.updateContent(
    compositionId,
    {
      shots,
      ...(staleCut
        ? {
            timeline: withDirectorTracks(
              current.timeline,
              { music: keptMusic(current.timeline, totalMs), voice: [], sfx: [] },
              totalMs
            ),
          }
        : {}),
      ...(brief ? { brief: { ...current.brief, summary: brief.slice(0, limits.briefSummaryMaxLength) } } : {}),
      ...(product && !products.includes(product)
        ? { brandKit: { ...current.brandKit, productFileIds: withDirectorProduct(products, product) } }
        : {}),
    },
    'Saving the storyboard'
  );
  const storyboardBrief = brief?.slice(0, limits.briefSummaryMaxLength) ?? current.brief.summary ?? '';
  await production.briefSaved?.(storyboardBrief);
  forgetProductionCalls(compositionId);
  const linesChanged = resolved.flatMap(({ shot, source }) =>
    source?.voiceLine && source.voiceLine !== shot.voiceLine
      ? [{ shot: source.id, was: source.voiceLine, now: shot.voiceLine ?? '' }]
      : []
  );
  return JSON.stringify({
    shots: shots.map((shot, index) => {
      const was = resolved[index]?.source?.id;
      return {
        id: shot.id,
        ...(was && was !== shot.id ? { was } : {}),
        title: shot.title,
        durationMs: shot.durationMs,
        ...(shot.voiceLine ? { voiceLine: shot.voiceLine } : {}),
        ...(shot.characterIds ? { characters: shot.characterIds } : {}),
        ...(shot.fileIds.length > 0 ? { takesKept: true } : {}),
      };
    }),
    totalSeconds: totalMs / 1000,
    ...(lost.length > 0 ? { takesDropped: lost } : {}),
    ...(linesChanged.length > 0 ? { linesChanged } : {}),
    ...(rewriteLines && dropped.length > 0 ? { linesRemoved: dropped } : {}),
    next:
      'Call production_generate_shot to make the takes and clips; a shot that kept its takes is skipped unless it ' +
      'needs a clip.' +
      (staleCut
        ? " The old cut's voiceover and sound effects were cleared: call production_add_audio again with them."
        : ''),
  });
}

export const productionStoryboardTool: ToolDefinition = {
  schema: {
    name: 'production_storyboard',
    description:
      'Write the storyboard of a Studio production: every shot in order with its image prompt, length and voice ' +
      'line. Carry over each current shot you are not re-imagining with keep. Plan the shots as the system context ' +
      'says; an ad is about 4 shots for 15 seconds. Then call production_generate_shot.',
    parameters: {
      type: 'object',
      properties: {
        compositionId: COMPOSITION_ID,
        brief: {
          type: 'string',
          description: "The one-line brief to save, when the user gave one that isn't saved yet.",
        },
        productFileId: { type: 'string', description: 'Product photo (a Files id), saved to the brand kit.' },
        shots: {
          type: 'array',
          minItems: 1,
          maxItems: DIRECTOR_MAX_SHOTS,
          items: {
            type: 'object',
            properties: {
              keep: {
                type: 'string',
                description:
                  'Current shot id (e.g. "shot-3") to carry over with its prompt, takes, clip and voice line; omit ' +
                  'prompt. Other fields default to current; voiceLine "" removes it.',
              },
              title: { type: 'string', description: 'A short name, e.g. "Hook".' },
              intent: { type: 'string', description: 'What the shot is for, e.g. "product reveal".' },
              prompt: {
                type: 'string',
                description:
                  'Image prompt for a new shot: subject, setting, light, camera, product. When the system context says ' +
                  'shots are drawn as motion graphics, the real screen and copy it shows instead.',
              },
              durationSeconds: { type: 'number', minimum: 1, maximum: 30, description: 'Length in the cut.' },
              voiceLine: { type: 'string', description: 'Voiceover and caption, about 2 words per second.' },
              characters: {
                type: 'array',
                items: { type: 'string' },
                description: 'Brand kit character names or ids in this shot. Omit to keep the current; [] removes.',
              },
            },
          },
        },
        rewriteLines: {
          type: 'boolean',
          description: 'Only when the user asked to reword or remove voice lines, or to rewrite the piece.',
        },
        replace: {
          type: 'boolean',
          description: 'Only when the user asked for new pictures: lets a shot with takes get a new prompt.',
        },
      },
      required: ['compositionId', 'shots'],
    },
  },
  run: (input, context) => reported(() => storyboard(input, requireProduction(input, context))),
};

// ---- server-run actions ----

/**
 * Same arguments, same run id: a re-call attaches to the jobs its first call started instead of paying again.
 * The prompt is part of the key so a re-imagined shot gets new takes.
 */
export function actionRunId(sessionId: string, compositionId: string, action: ProductionAction, salt = ''): string {
  return createHash('sha256')
    .update(`${sessionId}\0${compositionId}\0${JSON.stringify(action)}\0${salt}`)
    .digest('hex')
    .slice(0, 40);
}

type ActionOutcome = { status: 'done' | 'pending' | 'failed'; message?: string };

type StepRun = { runId: string; done: boolean };

// A finished job changes the files a fresh run id is built from, so a "keep waiting" re-call must reuse the
// run ids its earlier call started and skip what finished, or a retake/reanimate/replace pays twice.
const MAX_REMEMBERED_CALLS = 200;
/** ms. Past this a re-call starts over; far longer than any wait the director keeps up. */
const REMEMBERED_CALL_TTL_MS = 30 * 60_000;
const rememberedCalls = new Map<string, { compositionId: string; at: number; steps: Map<string, StepRun> }>();

/** A storyboard renumbers and re-prompts shots, so nothing remembered for the production still applies. */
export function forgetProductionCalls(compositionId: string): void {
  for (const [key, entry] of rememberedCalls) {
    if (entry.compositionId === compositionId) rememberedCalls.delete(key);
  }
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : entry
  );

function callMemo(tool: string, sessionId: string, compositionId: string, input: Record<string, unknown>) {
  const key = [tool, sessionId, compositionId, canonical(input)].join('\0');
  const now = Date.now();
  const prior = rememberedCalls.get(key);
  const steps = prior && now - prior.at < REMEMBERED_CALL_TTL_MS ? prior.steps : new Map<string, StepRun>();
  rememberedCalls.delete(key);
  rememberedCalls.set(key, { compositionId, at: now, steps });
  while (rememberedCalls.size > MAX_REMEMBERED_CALLS) {
    const oldest = rememberedCalls.keys().next().value;
    if (oldest === undefined) break;
    rememberedCalls.delete(oldest);
  }
  return { steps, forget: () => rememberedCalls.delete(key) };
}

async function runStep(
  production: ProductionToolContext,
  steps: Map<string, StepRun>,
  step: string,
  action: ProductionAction,
  freshRunId: () => string,
  signal: AbortSignal,
  deadline: number
): Promise<ActionOutcome> {
  const prior = steps.get(step);
  if (prior?.done) return { status: 'done' };
  const runId = prior?.runId ?? freshRunId();
  const outcome = await runToDone(production, action, runId, signal, deadline);
  if (outcome.status === 'failed') steps.delete(step);
  else steps.set(step, { runId, done: outcome.status === 'done' });
  return outcome;
}

async function runToDone(
  production: ProductionToolContext,
  action: ProductionAction,
  runId: string,
  signal: AbortSignal,
  deadline: number
): Promise<ActionOutcome> {
  for (;;) {
    try {
      const result = await production.client.runAction(production.compositionId, { action, runId });
      if (result.status === 'done' || Date.now() >= deadline || signal.aborted) return result;
    } catch (error) {
      return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
    await pause(production.pollMs ?? DEFAULT_POLL_MS, signal);
  }
}

const stepOn = (composition: ProductionComposition, step: DirectorOptionalStep) =>
  directorStepOn(composition.directorSteps, step);

// ---- production_generate_shot ----

interface ShotPlan {
  composition: ProductionComposition;
  selected: StudioShot[];
  chosen: { shotId: string; fileId: string }[];
  retake: boolean;
  animate: boolean;
  reanimate: boolean;
  /** Selected shots with a usable scene the director wrote. */
  authored: ReadonlySet<string>;
}

function readChosen(value: unknown): { shotId: string; fileId: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry =>
    typeof entry === 'object' &&
    entry !== null &&
    typeof (entry as Record<string, unknown>).shotId === 'string' &&
    typeof (entry as Record<string, unknown>).fileId === 'string'
      ? [{ shotId: (entry as { shotId: string }).shotId, fileId: (entry as { fileId: string }).fileId.toLowerCase() }]
      : []
  );
}

async function planShots(input: Record<string, unknown>, production: ProductionToolContext): Promise<ShotPlan> {
  const composition = await production.client.get(production.compositionId);
  const shotIds = stringList(input.shotIds);
  const unknown = (shotIds ?? []).filter(id => !composition.shots.some(shot => shot.id === id));
  if (unknown.length > 0) throw new ProductionToolError(`no shot with id ${unknown.join(', ')}.`);
  const selected = shotIds ? composition.shots.filter(shot => shotIds.includes(shot.id)) : composition.shots;
  if (selected.length === 0) throw new ProductionToolError('the production has no shots; storyboard it first.');
  const authored = new Set<string>();
  for (const shot of production.local?.scenes ? selected : []) {
    if (await production.local?.scenes?.has(shot, aspectsOf(composition))) authored.add(shot.id);
  }
  return {
    composition,
    selected,
    authored,
    chosen: readChosen(input.chosenTakes),
    retake: optionalBoolean(input, 'retake') === true,
    animate: optionalBoolean(input, 'animate') !== false && stepOn(composition, 'clips'),
    reanimate: optionalBoolean(input, 'reanimate') === true,
  };
}

const needsTakes = (shot: StudioShot, plan: Pick<ShotPlan, 'retake'>) =>
  !!shot.prompt && (plan.retake || !shot.chosenFileId);

// Credits animation runs on the server, which cannot read a take kept on this computer.
const LOCAL_TAKE_ON_CREDITS =
  'clip not started: the chosen take is only on this computer, so it cannot be animated with credits. ' +
  'Set Animated clips to Generate locally, or make the take with credits.';

// A local retake can fail and leave the shot's current take in place, so only a take already known to be local
// is left out of the credit count.
const localStillOnly = (shot: StudioShot, plan: ShotPlan, production: ProductionToolContext): boolean => {
  if (needsTakes(shot, plan) && !runsHere(production, 'images')) return false;
  const take = plan.chosen.find(entry => entry.shotId === shot.id)?.fileId ?? shot.chosenFileId;
  return take ? isStudioLocalFileId(take) : runsHere(production, 'images');
};

function cloudShotWork(plan: ShotPlan, production: ProductionToolContext): { takes: number; clips: number } {
  const takes = plan.selected.filter(
    shot => needsTakes(shot, plan) && !takesHere(production, shot.id, plan.authored)
  ).length;
  // A new pick or a retake drops the shot's clip before the animation pass, so that shot is animated again.
  const willAnimate = (shot: StudioShot) =>
    plan.reanimate || !shot.clipFileId || plan.chosen.some(entry => entry.shotId === shot.id) || needsTakes(shot, plan);
  const clips =
    plan.animate && !runsHere(production, 'clips')
      ? plan.selected.filter(shot => willAnimate(shot) && !localStillOnly(shot, plan, production)).length
      : 0;
  return { takes, clips };
}

// The runner gives each call its own context. A refresh may discover paid work even after the
// approval check found none, so that call must still run only free steps.
const freeShotCalls = new WeakSet<ToolContext>();
const SHOT_CREDITS_NEED_APPROVAL = 'The shot changed. Run this step again to approve credits.';

export const productionGenerateShotTool: ToolDefinition = {
  schema: {
    name: 'production_generate_shot',
    description:
      'Make the takes and clips for the shots of a Studio production. For each shot without a chosen take it ' +
      'makes image takes from the shot prompt with the product and characters as references, picks the first ' +
      'finished take, then animates it into a video clip. Waits for the jobs; if some are still running when it ' +
      'returns, call it again with the same arguments to keep waiting (nothing is started twice, and what ' +
      'already finished is not made again). Then call ' +
      'production_add_audio.',
    parameters: {
      type: 'object',
      properties: {
        compositionId: COMPOSITION_ID,
        shotIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'The shots to work on; omit for every shot.',
        },
        retake: { type: 'boolean', description: 'Make new takes even for shots that already have a chosen take.' },
        animate: { type: 'boolean', description: 'Animate each chosen take into a clip. Default true.' },
        chosenTakes: {
          type: 'array',
          items: {
            type: 'object',
            properties: { shotId: { type: 'string' }, fileId: { type: 'string' } },
            required: ['shotId', 'fileId'],
          },
          description: "Pick a different take for a shot (one of that shot's files); its old clip is dropped.",
        },
        reanimate: { type: 'boolean', description: 'Animate the shots again even when they already have a clip.' },
      },
      required: ['compositionId'],
    },
  },

  async needsApproval(input, context) {
    const production = context.production;
    freeShotCalls.delete(context);
    if (!production?.local) return true;
    try {
      const { takes, clips } = cloudShotWork(await planShots(input, requireProduction(input, context)), production);
      if (takes > 0 || clips > 0) return true;
      freeShotCalls.add(context);
      return false;
    } catch {
      return true;
    }
  },

  async approval(input, context) {
    const production = requireProduction(input, context);
    const plan = await planShots(input, production);
    const { takes, clips } = cloudShotWork(plan, production);
    return {
      detail:
        `Make takes for ${takes} shot(s)${clips > 0 ? ` and animate up to ${clips} clip(s)` : ''} for this production.\n` +
        'This spends credits on your Bike4Mind account.',
      key: `production_generate_shot:${production.compositionId}:${JSON.stringify(input)}`,
      askInAuto: true,
    } satisfies ApprovalPrompt;
  },

  run: (input, context) =>
    waitingOnJobs(context, async () => {
      const production = requireProduction(input, context);
      const { client, compositionId } = production;
      const freeOnly = freeShotCalls.delete(context);
      const plan = await planShots(input, production);
      const deadline = Date.now() + (production.waitMs ?? DEFAULT_WAIT_MS);
      const sessionId = context.sessionId ?? '';
      const memo = callMemo('production_generate_shot', sessionId, compositionId, input);
      const reports = new Map<string, { pending?: string[]; problem?: string; template?: string }>();
      const note = (id: string, patch: { pending?: string; problem?: string; template?: string }) => {
        const entry = reports.get(id) ?? {};
        reports.set(id, {
          ...entry,
          ...(patch.pending ? { pending: [...(entry.pending ?? []), patch.pending] } : {}),
          ...(patch.problem ? { problem: patch.problem } : {}),
          ...(patch.template ? { template: `drawn from a plain template: ${patch.template}` } : {}),
        });
      };

      if (plan.chosen.length > 0 && !memo.steps.get('choose')?.done) {
        const shots = plan.composition.shots.map(shot => {
          const pick = plan.chosen.find(entry => entry.shotId === shot.id);
          if (!pick) return shot;
          if (!shot.fileIds.includes(pick.fileId)) {
            throw new ProductionToolError(`${pick.fileId} is not one of shot ${shot.id}'s files.`);
          }
          const { clipFileId: _dropped, ...rest } = shot;
          return { ...rest, chosenFileId: pick.fileId };
        });
        await client.updateContent(compositionId, { shots }, 'Choosing the takes');
        memo.steps.set('choose', { runId: '', done: true });
      }

      for (const shot of plan.selected) {
        // A prompt-less shot still gets a local clip rendered from its words, so it is not a problem then.
        const wordsOnly = plan.animate && runsHere(production, 'clips') && !plan.retake;
        if (!shot.prompt && (plan.retake || !shot.chosenFileId) && !wordsOnly)
          note(shot.id, { problem: 'no prompt; storyboard it first' });
        if (!needsTakes(shot, plan)) continue;
        context.report?.progress(`Making takes for ${shot.id}...`);
        if (takesHere(production, shot.id, plan.authored)) {
          const local = production;
          await localStep(
            memo.steps,
            `local-take:${shot.id}:${shot.prompt ?? ''}`,
            context.signal,
            () => localTake(local, plan.composition, shot, context.signal, template => note(shot.id, { template })),
            message => note(shot.id, { problem: `take failed: ${message}` })
          );
          continue;
        }
        if (freeOnly) {
          note(shot.id, { problem: SHOT_CREDITS_NEED_APPROVAL });
          continue;
        }
        const action: ProductionAction = { kind: 'regenerate_shot', shotId: shot.id };
        const outcome = await runStep(
          production,
          memo.steps,
          `takes:${shot.id}:${shot.prompt ?? ''}`,
          action,
          () =>
            actionRunId(
              sessionId,
              compositionId,
              action,
              `${shot.prompt ?? ''}:${shot.chosenFileId ?? ''}:${shot.fileIds.join(',')}`
            ),
          context.signal,
          deadline
        );
        if (outcome.status === 'pending') note(shot.id, { pending: 'takes' });
        else if (outcome.status === 'failed') note(shot.id, { problem: `takes failed: ${outcome.message ?? ''}` });
        else if (outcome.message) note(shot.id, { problem: outcome.message });
      }

      let videoNote: string | undefined;
      if (!plan.animate && optionalBoolean(input, 'animate') !== false) {
        videoNote = 'Animated clips are turned off for this production, so the chosen stills are the cut.';
      }
      if (plan.animate) {
        const fresh = await client.get(compositionId);
        const selected = (shot: { id: string }) => plan.selected.some(entry => entry.id === shot.id);
        // A stand-in clip is replaced on a later call once the chosen image downloads.
        const standIns = new Set<string>();
        if (runsHere(production, 'clips') && !plan.reanimate) {
          for (const shot of fresh.shots) {
            if (selected(shot) && shot.chosenFileId && shot.clipFileId) {
              if (await production.local.isStandIn(shot.clipFileId)) standIns.add(shot.id);
            }
          }
        }
        const toAnimate = fresh.shots.filter(
          shot =>
            selected(shot) &&
            (!!shot.chosenFileId || runsHere(production, 'clips')) &&
            (plan.reanimate || !shot.clipFileId || standIns.has(shot.id)) &&
            !reports.get(shot.id)?.pending
        );
        for (const shot of toAnimate) {
          context.report?.progress(`Animating ${shot.id}...`);
          if (runsHere(production, 'clips')) {
            const local = production;
            const clipStepKey = `local-clip:${shot.id}:${shot.chosenFileId ?? ''}:${shot.clipFileId ?? ''}`;
            let fallback: string | undefined;
            await localStep(
              memo.steps,
              clipStepKey,
              context.signal,
              async () => {
                fallback = await localClip(local, fresh, shot, context.signal, standIns.has(shot.id), {
                  template: template => note(shot.id, { template }),
                  missing: problem => note(shot.id, { problem }),
                  ratio: (ratio, position, count) => {
                    const of = count > 1 ? ` (${position} of ${count})` : '';
                    context.report?.progress(`Animating ${shot.id} in ${ratio}${of}...`);
                  },
                });
              },
              message => note(shot.id, { problem: `clip failed: ${message}` })
            );
            if (fallback) {
              // A pending job on another shot can keep this call's memo alive across retries.
              memo.steps.delete(clipStepKey);
              note(shot.id, { problem: fallback });
            }
            continue;
          }
          if (shot.chosenFileId && isStudioLocalFileId(shot.chosenFileId)) {
            note(shot.id, { problem: LOCAL_TAKE_ON_CREDITS });
            continue;
          }
          if (freeOnly) {
            note(shot.id, { problem: SHOT_CREDITS_NEED_APPROVAL });
            continue;
          }
          const action: ProductionAction = { kind: 'animate_shot', shotId: shot.id };
          const outcome = await runStep(
            production,
            memo.steps,
            `clip:${shot.id}:${shot.chosenFileId ?? ''}`,
            action,
            () => actionRunId(sessionId, compositionId, action, `${shot.chosenFileId ?? ''}:${shot.clipFileId ?? ''}`),
            context.signal,
            deadline
          );
          if (outcome.status === 'pending') note(shot.id, { pending: 'clip' });
          else if (outcome.status === 'failed') note(shot.id, { problem: `clip failed: ${outcome.message ?? ''}` });
          else if (outcome.message) note(shot.id, { problem: outcome.message });
        }
      }

      const final = await client.get(compositionId);
      const summary = final.shots
        .filter(shot => plan.selected.some(selected => selected.id === shot.id))
        .map(shot => ({
          id: shot.id,
          takes: shot.fileIds.length,
          ...(shot.chosenFileId ? { chosenFileId: shot.chosenFileId } : {}),
          ...(shot.clipFileId ? { clipFileId: shot.clipFileId } : {}),
          ...reports.get(shot.id),
        }));
      const stillRunning = summary.some(shot => (shot.pending?.length ?? 0) > 0);
      if (!stillRunning) memo.forget();
      return JSON.stringify({
        shots: summary,
        ...(videoNote ? { note: videoNote } : {}),
        ...(stillRunning ? { pending: true } : {}),
        next: stillRunning
          ? 'Some jobs are still running: in this same turn, call production_generate_shot again with the same ' +
            'arguments to wait for them. Do not end the turn or ask the user.'
          : 'Call production_add_audio, then production_assemble, in this same turn.' +
            (summary.some(shot => shot.template)
              ? ' Tell the user at the end which shots were drawn from a plain template, and why.'
              : ''),
      });
    }),
};

// ---- production_add_audio ----

const AUDIO_PARTS = ['music', 'voiceover', 'soundEffects'] as const;
type AudioPart = (typeof AUDIO_PARTS)[number];
const AUDIO_TRACK = { music: 'music', voiceover: 'voice', soundEffects: 'sfx' } as const;

interface AudioPlan {
  composition: ProductionComposition;
  parts: { part: AudioPart; action: ProductionAction }[];
  notes: string[];
}

async function planAudio(input: Record<string, unknown>, production: ProductionToolContext): Promise<AudioPlan> {
  const composition = await production.client.get(production.compositionId);
  if (composition.shots.length === 0)
    throw new ProductionToolError('the production has no shots; storyboard it first.');
  const replace = new Set(
    (stringList(input.replace) ?? []).filter((part): part is AudioPart =>
      (AUDIO_PARTS as readonly string[]).includes(part)
    )
  );
  const { timeline } = composition;
  const wants = (part: AudioPart, existing: readonly unknown[]) => existing.length === 0 || replace.has(part);
  const parts: AudioPlan['parts'] = [];
  const notes: string[] = [];
  const allowed = (step: DirectorOptionalStep) => {
    const on = stepOn(composition, step);
    if (!on) notes.push(`${step} is turned off for this production, so none was made.`);
    return on;
  };
  if (optionalBoolean(input, 'voiceover') !== false && wants('voiceover', directorClips(timeline, 'voice'))) {
    if (!composition.shots.some(shot => shot.voiceLine))
      notes.push('No shot has a voice line, so there is no voiceover.');
    else if (allowed('voiceover')) parts.push({ part: 'voiceover', action: { kind: 'regenerate_voiceover' } });
  }
  const effects = Array.isArray(input.soundEffects) ? input.soundEffects.length : 0;
  if (effects > 0 && wants('soundEffects', directorClips(timeline, 'sfx')) && allowed('soundEffects')) {
    parts.push({ part: 'soundEffects', action: { kind: 'add_sound_effects' } });
    if (!runsHere(production, 'soundEffects'))
      notes.push("Sound effects are made for every shot from the shots' own descriptions.");
  }
  const music = input.music;
  if (
    typeof music === 'object' &&
    music !== null &&
    wants('music', directorClips(timeline, 'music')) &&
    allowed('music')
  ) {
    parts.push({ part: 'music', action: { kind: 'change_music' } });
    if (!runsHere(production, 'music')) notes.push("The music bed is made from the production's brief and tone.");
  }
  return { composition, parts, notes };
}

export const productionAddAudioTool: ToolDefinition = {
  schema: {
    name: 'production_add_audio',
    description:
      'Add sound to a Studio production: an instrumental music bed sized to the cut, a voiceover made from the ' +
      "shots' voice lines, and short sound effects, all placed on the timeline. A part already on the timeline is " +
      'kept unless named in `replace`. Run it after the shots are final (production_generate_shot), then call ' +
      'production_assemble.',
    parameters: {
      type: 'object',
      properties: {
        compositionId: COMPOSITION_ID,
        music: {
          type: 'object',
          properties: { prompt: { type: 'string' } },
          description:
            'An instrumental bed for the whole cut: genre, mood, tempo. Never name a real artist. Omit for none. On ' +
            'this computer it is the closest library bed: calm, warm, corporate, upbeat, electronic, energetic or cinematic.',
        },
        voiceover: { type: 'boolean', description: "Speak each shot's voiceLine over that shot. Default true." },
        soundEffects: {
          type: 'array',
          items: {
            type: 'object',
            properties: { shotId: { type: 'string' }, prompt: { type: 'string' } },
            required: ['shotId', 'prompt'],
          },
          description:
            'At most one short effect per shot, played as the shot starts. Name the sound, not the picture. When this ' +
            'step runs on this computer it plays a library effect only on the shots listed, so list a few key moments ' +
            'rather than every shot; the library has whoosh, click, pop, impact, chime, riser and keyboard sounds. ' +
            "Bike4Mind credits generate an effect for every shot from the shots' descriptions instead.",
        },
        replace: {
          type: 'array',
          items: { type: 'string', enum: [...AUDIO_PARTS] },
          description: 'Parts to make again even though the timeline already has them. Each remake is charged again.',
        },
      },
      required: ['compositionId'],
    },
  },

  async needsApproval(input, context) {
    const production = context.production;
    if (!production?.local) return true;
    try {
      const plan = await planAudio(input, requireProduction(input, context));
      return plan.parts.some(({ part }) => !runsHere(production, part));
    } catch {
      return true;
    }
  },

  async approval(input, context) {
    const production = requireProduction(input, context);
    const plan = await planAudio(input, production);
    const paid = plan.parts.filter(({ part }) => !runsHere(production, part));
    return {
      detail:
        `Make ${paid.map(({ part }) => part).join(', ') || 'no new audio'} for this production.\n` +
        'This spends credits on your Bike4Mind account.',
      key: `production_add_audio:${production.compositionId}:${JSON.stringify(input)}`,
      askInAuto: true,
    } satisfies ApprovalPrompt;
  },

  run: (input, context) =>
    waitingOnJobs(context, async () => {
      const production = requireProduction(input, context);
      const plan = await planAudio(input, production);
      const deadline = Date.now() + (production.waitMs ?? DEFAULT_WAIT_MS);
      const memo = callMemo('production_add_audio', context.sessionId ?? '', production.compositionId, input);
      const added: Partial<Record<AudioPart, boolean>> = {};
      const notes = [...plan.notes];
      let pending = false;
      const lines = plan.composition.shots.map(shot => shot.voiceLine ?? '').join('|');
      for (const { part, action } of plan.parts) {
        context.report?.progress(`Making the ${part}...`);
        if (runsHere(production, part)) {
          const local = production;
          let partNotes: string[] = [];
          const ok = await localStep(
            memo.steps,
            `local-audio:${part}`,
            context.signal,
            async () => {
              partNotes = await localAudio(part, local, plan.composition, input, context.signal);
            },
            message => notes.push(`${part} failed: ${message}`)
          );
          if (ok) {
            added[part] = true;
            notes.push(...partNotes);
          }
          continue;
        }
        // The lane's current clips are in the key, so a replace after a finished one starts a new job.
        const laid = directorClips(plan.composition.timeline, AUDIO_TRACK[part])
          .map(clip => ('fileId' in clip ? clip.fileId : clip.id))
          .join(',');
        const outcome = await runStep(
          production,
          memo.steps,
          `audio:${part}`,
          action,
          () => actionRunId(context.sessionId ?? '', production.compositionId, action, `${lines}:${laid}`),
          context.signal,
          deadline
        );
        if (outcome.status === 'pending') pending = true;
        else if (outcome.status === 'failed') notes.push(`${part} failed: ${outcome.message ?? ''}`);
        else {
          added[part] = true;
          if (outcome.message) notes.push(outcome.message);
        }
      }
      if (!pending) memo.forget();
      return JSON.stringify({
        added,
        ...(notes.length > 0 ? { notes } : {}),
        ...(pending ? { pending: true } : {}),
        next: pending
          ? 'Some audio is still rendering: in this same turn, call production_add_audio again with the same ' +
            'arguments to wait for it. Do not end the turn or ask the user.'
          : 'Call production_assemble to lay out the cut, in this same turn.',
      });
    }),
};

// ---- production_assemble ----

async function assemble(input: Record<string, unknown>, production: ProductionToolContext): Promise<string> {
  const { client, compositionId } = production;
  const composition = await client.get(compositionId);
  const { slots, totalMs } = layoutShots(composition.shots);
  if (slots.length === 0) throw new ProductionToolError('the production has no shots; storyboard it first.');
  const clipsOn = stepOn(composition, 'clips');
  const missing = slots.filter(slot => !shotPicture(slot.shot, clipsOn)).map(slot => slot.shot.id);
  if (missing.length === slots.length) {
    throw new ProductionToolError('no shot has a take yet; call production_generate_shot first.');
  }
  const video = buildVideoClips(slots, clipsOn);
  const captions =
    optionalBoolean(input, 'captions') !== false && stepOn(composition, 'captions') ? buildCaptionClips(slots) : [];
  const timeline = withDirectorTracks(
    composition.timeline,
    {
      video,
      captions,
      ...(!stepOn(composition, 'voiceover') ? { voice: [] } : {}),
      ...(!stepOn(composition, 'music') ? { music: [] } : {}),
      ...(!stepOn(composition, 'soundEffects') ? { sfx: [] } : {}),
    },
    totalMs
  );
  await client.updateContent(compositionId, { timeline }, 'Laying out the cut');
  return JSON.stringify({
    durationSeconds: totalMs / 1000,
    clips: video.length,
    stills: slots
      .filter(slot => {
        const picture = shotPicture(slot.shot, clipsOn);
        return picture !== undefined && picture !== slot.shot.clipFileId;
      })
      .map(slot => slot.shot.id),
    captions: captions.length,
    audio: {
      music: directorClips(timeline, 'music').length,
      voice: directorClips(timeline, 'voice').length,
      sfx: directorClips(timeline, 'sfx').length,
    },
    ...(missing.length > 0 ? { shotsWithoutTakes: missing } : {}),
    next:
      'Tell the user the cut is ready: they can play it right here in the chat, and Export opens it in ' +
      'Studio > Productions to export. Say plainly what is missing or short: stills, voice lines a tool reported cut, and ' +
      'any part that failed.',
  });
}

export const productionAssembleTool: ToolDefinition = {
  schema: {
    name: 'production_assemble',
    description:
      "Lay out the cut of a Studio production on its timeline: each shot's clip (or its chosen still) end to end in " +
      'shot order, captions from the voice lines, and the audio already added, all fitted to the shots. Run it ' +
      'last; then tell the user the production is ready to preview in Studio.',
    parameters: {
      type: 'object',
      properties: {
        compositionId: COMPOSITION_ID,
        captions: { type: 'boolean', description: 'Caption each shot with its voice line. Default true.' },
      },
      required: ['compositionId'],
    },
  },
  run: (input, context) => reported(() => assemble(input, requireProduction(input, context))),
};

/** In DIRECTOR_TOOLS order; productionTools.test.ts checks the two stay in step. */
export const PRODUCTION_TOOLS: readonly ToolDefinition[] = [
  productionStoryboardTool,
  productionGenerateShotTool,
  productionAddAudioTool,
  productionAssembleTool,
];
