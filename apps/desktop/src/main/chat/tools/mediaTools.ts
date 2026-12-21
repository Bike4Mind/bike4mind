import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import {
  ASPECT_RATIOS,
  IMAGE_MODEL_CATALOG,
  ImageModels,
  RESOLUTION_TIERS,
  TTS_MAX_INPUT_CHARS,
  type PublicMusicModel,
  type VideoModel,
  type VoiceGenerationVendor,
} from '@bike4mind/common';
import {
  generateMusic,
  generateSoundEffect,
  synthesizeSpeech,
  type AudioDeps,
  type AudioOutcome,
} from '../media/audioGeneration';
import { generateImage } from '../media/imageGeneration';
import { MediaToolError } from '../media/MediaApiClient';
import { planMusicRequest, type MusicPlan } from '../media/musicModels';
import {
  locateGeneratedImage,
  resolveAttachedImage,
  resolveInputImage,
  uploadInputImage,
  type InputImage,
} from '../media/imageInput';
import {
  describeVideoModel,
  planVideoRequest,
  resolveVideoModel,
  typicalRenderSeconds,
  type VideoPlan,
} from '../media/videoModels';
import { recordRecentFile } from './recentFiles';
import { recordSessionWrite } from './sessionScripts';
import { showImage, sniffImageType } from './toolImages';
import {
  optionalNumber,
  requireString,
  type ApprovalPrompt,
  type MediaContext,
  type ToolContext,
  type ToolDefinition,
  type ToolSchema,
} from './types';
import { realpathNearest } from './paths';
import { resolveWritablePath, withPathLock } from './writeTools';

/**
 * Why every one of these declares the approval the shell tools use.
 *
 * The local tools ask for SAFETY - a command runs code on the machine. These ask for COST: every
 * one of them spends the user's credits at a provider, and a bad generation cannot be undone by
 * reading the right file next. The card shows in "Ask for approval" only; Approve for me and Full
 * access run these unasked, because the user chose a mode that does not stop for credits.
 *
 * `key` carries the full request, so "always in this chat" covers a retry of the identical
 * generation and nothing else. A different prompt is a different spend and asks again.
 */

/**
 * Preferred image model, when the deployment offers it. The cheapest of the current OpenAI
 * image family on purpose: this runs on someone's credits at a model's discretion, so the
 * default is the low-cost one and a caller who wants better names it explicitly.
 */
export const GENERATED_IMAGE_TOOL = 'generate_image';
const PREFERRED_IMAGE_MODEL: string = ImageModels.GPT_IMAGE_1_MINI;

const DEFAULT_TTS_PROVIDER: VoiceGenerationVendor = 'openai';

function requireMedia(context: ToolContext): MediaContext {
  if (!context.media) {
    throw new Error('Generation is unavailable: this app is not signed in to a Bike4Mind server.');
  }
  return context.media;
}

function optionalString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Bytes as the approval prompt and the model-facing result both want to read them. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** One line of the prompt, cut so a wall of text cannot push the buttons off screen. */
function excerpt(text: string, limit = 400): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= limit ? oneLine : `${oneLine.slice(0, limit - 3)}...`;
}

/**
 * Run a generation, lifting a credit or provider outcome onto the call before it propagates.
 *
 * The notice has to be reported even on the failure path: "you are out of credits" is the one
 * failure the user can act on, and it must not arrive as red monospace text inside a collapsed
 * tool call.
 */
async function reporting<T>(context: ToolContext, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof MediaToolError && error.notice) context.report?.notice(error.notice);
    throw error;
  }
}

/**
 * Which image model to send. Resolved against the server's catalog rather than guessed: the
 * list is assembled from the account's effective provider keys, so a hardcoded id would 4xx on
 * a stack that holds no key for it. A named model the server does not offer is refused here,
 * with the offered ids in the message, rather than spent on a rejected request.
 */
async function resolveImageModel(media: MediaContext, requested: string | undefined, references = 0): Promise<string> {
  const offered = await media.listImageModels();
  const fits = (model: string) => references === 0 || maxReferenceImages(model) >= references;
  const able = offered.filter(fits);

  if (requested) {
    if (offered.length > 0 && !offered.includes(requested)) {
      throw new Error(`This server does not offer the image model "${requested}". It offers: ${offered.join(', ')}.`);
    }
    if (!fits(requested)) {
      const limit = maxReferenceImages(requested);
      const takes = limit === 0 ? 'no reference images' : `at most ${limit} reference image(s)`;
      throw new Error(
        `The image model "${requested}" takes ${takes}, and this request has ${references}. ` +
          (able.length > 0 ? `These take that many: ${able.join(', ')}. ` : 'This server offers none that does. ') +
          CATALOG_LIMIT_NOTE
      );
    }
    return requested;
  }

  if (offered.length === 0) {
    throw new Error('This server offers no image-generation models, so there is nothing to generate with.');
  }
  if (able.length === 0) {
    throw new Error(
      `This server offers no image model that takes ${references} reference image(s). ${CATALOG_LIMIT_NOTE}`
    );
  }
  return able.includes(PREFERRED_IMAGE_MODEL) ? PREFERRED_IMAGE_MODEL : able[0];
}

// The offered list comes from /api/models, which carries no reference limit, so the bundled catalog decides.
const CATALOG_LIMIT_NOTE =
  "Reference limits come from this app version's image model catalog, so a model newer than the app counts as " +
  'taking none until the app is updated.';

/** The most reference images a model takes when generating, by the shared catalog; 0 for one it does not list. */
function maxReferenceImages(model: string): number {
  if (!Object.hasOwn(IMAGE_MODEL_CATALOG, model)) return 0;
  return IMAGE_MODEL_CATALOG[model as ImageModels].modes.generate?.inputs.reference?.max ?? 0;
}

/** A list argument; a lone string is taken as a list of one, since models often send that. */
function stringList(input: Record<string, unknown>, key: string): string[] {
  const value = input[key];
  if (value === undefined || value === null || value === '') return [];
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item.length === 0)) {
    throw new Error(`${key} must be a list of strings.`);
  }
  return value as string[];
}

interface ImageCall {
  prompt: string;
  model: string;
  size: string | undefined;
  references: InputImage[];
}

/** Worked out the same way at approval and at run time, as prepareVideo is and for the same reasons. */
async function prepareImage(input: Record<string, unknown>, context: ToolContext): Promise<ImageCall> {
  const media = requireMedia(context);
  const prompt = requireString(input, 'prompt');
  const references: InputImage[] = [];
  // Keyed on the resolved path, so one file named two ways is uploaded and counted once.
  const add = (image: InputImage | undefined) => {
    if (image && !references.some(seen => seen.kind === image.kind && seen.path === image.path)) references.push(image);
  };
  for (const reference of stringList(input, 'referenceAttachedImages')) {
    add(await resolveAttachedImage(reference, media));
  }
  for (const id of stringList(input, 'referenceGeneratedImages')) {
    add(await resolveInputImage(id, undefined, context, media.store));
  }
  for (const path of stringList(input, 'referenceImagePaths')) {
    add(await resolveInputImage(undefined, path, context, media.store));
  }
  const model = await resolveImageModel(media, optionalString(input, 'model'), references.length);
  return { prompt, model, size: optionalString(input, 'size'), references };
}

function describeReference(image: InputImage): string {
  if (image.kind === 'generated') return `the generated image ${image.name}`;
  return image.kind === 'attachment' ? `the attached image ${image.name}` : image.path;
}

export const generateImageTool: ToolDefinition = {
  schema: {
    name: GENERATED_IMAGE_TOOL,
    description:
      'Generate an image from a text prompt on the Bike4Mind server and show it to the user. ' +
      'It can start from existing images: pass them as references to restyle a picture, change something in it, ' +
      'or combine several into a new one. The originals are left untouched. ' +
      'Costs the user credits and takes tens of seconds. The result is attached for you to see too, when the ' +
      'current model reads images, so you can check it against the request and build on it (model it in 3D, ' +
      'animate it, save it into the project).',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What to draw. Be specific; it is sent to the model as written.' },
        model: {
          type: 'string',
          description: 'Image model id. Omit to use this deployment default; a model it does not offer is refused.',
        },
        size: { type: 'string', description: 'Requested size, e.g. "1024x1024". Omit for the model default.' },
        referenceAttachedImages: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Images the user attached to a message in THIS conversation to base this one on, each by the path its ' +
            'attached-image-file note gives, or by its name. Use this, not referenceImagePaths, for an attachment.',
        },
        referenceGeneratedImages: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Ids of images generate_image made earlier in THIS conversation to base this one on, exactly as it ' +
            'reported them.',
        },
        referenceImagePaths: {
          type: 'array',
          items: { type: 'string' },
          description:
            "PNG, JPEG or WebP files inside the shared folders to base this one on. Each is uploaded to the user's " +
            'Bike4Mind files first. How many a model takes varies; more than it takes is refused.',
        },
      },
      required: ['prompt'],
    },
  },

  async approval(input, context) {
    const { prompt, model, size, references } = await prepareImage(input, context);
    const based = references.length
      ? `Based on ${references.map(describeReference).join(', ')}, uploaded to your Bike4Mind files first.\n`
      : '';

    return {
      detail:
        `Generate an image with ${model}${size ? ` at ${size}` : ''}.\n` +
        based +
        'This spends credits on your Bike4Mind account.\n\n' +
        excerpt(prompt),
      // JSON, so a separator inside a file name or the prompt cannot make two requests share a key.
      key: `generate_image:${JSON.stringify({
        model,
        size: size ?? null,
        references: references.map(image => ({ kind: image.kind, path: image.path })),
        prompt,
      })}`,
    } satisfies ApprovalPrompt;
  },

  async run(input, context) {
    const media = requireMedia(context);
    const { prompt, model, size, references } = await prepareImage(input, context);
    const progress = (text: string) => context.report?.progress(text);

    return reporting(context, async () => {
      const referenceFileIds: string[] = [];
      try {
        for (const image of references) {
          referenceFileIds.push(await uploadInputImage(image, media.client, context.signal, progress));
        }
        if (context.signal.aborted) throw new MediaToolError('The generation was stopped.');
      } catch (error) {
        // Only before submitting: once the job is sent, it may hold these files even if the answer was lost.
        await Promise.allSettled(referenceFileIds.map(id => media.client.deleteFile(id)));
        throw error;
      }

      const outcome = await generateImage(
        {
          prompt,
          model,
          ...(size ? { size } : {}),
          ...(referenceFileIds.length > 0 ? { referenceFileIds } : {}),
        },
        {
          client: media.client,
          store: media.store,
          sessionId: context.sessionId ?? '',
          signal: context.signal,
          progress,
        }
      );

      for (const item of outcome.media) context.report?.media(item);

      const sizes = outcome.media.map(item => formatBytes(item.byteLength)).join(', ');
      const ids = outcome.media.map(item => item.url.split('/').pop() ?? '');
      const seen = await showGenerated(context, media, ids);
      return [
        `Generated ${outcome.media.length} image(s) with ${model} (${sizes}) and displayed them to the user.`,
        seen,
        `Image id(s): ${ids.join(', ')}. Pass one as save_generated_image's id to keep it in the project (a modelling`,
        "reference, say), or as generate_video's inputGeneratedImage to animate it, when those tools are offered.",
      ].join(' ');
    });
  },
};

/**
 * Attach each generated image for the model's next request, and say what it was shown.
 *
 * The bytes are already on disk in this conversation's media folder, so this is a local read.
 * Seeing the result is what lets the model check it against the request and act on it (model
 * it, pick between variations); a model that reads no images is told why, and that it must not
 * describe what it has not seen.
 */
async function showGenerated(context: ToolContext, media: MediaContext, ids: readonly string[]): Promise<string> {
  const failures: string[] = [];
  const shown: string[] = [];
  for (const id of ids) {
    const stored = context.sessionId ? await media.store.read(context.sessionId, id) : null;
    const type = stored ? sniffImageType(stored.bytes) : null;
    if (!stored || !type) {
      failures.push(`${id} could not be read back`);
      continue;
    }
    const result = showImage(context, stored.bytes, type);
    if (result.ok) shown.push(result.pixels ? `${id} (${result.pixels})` : id);
    else failures.push(result.reason);
  }
  if (failures.length === 0) {
    return (
      `They are attached so you can see them too: ${shown.join(', ')}. They are shown again with the user's next ` +
      'message; after that, save one with save_generated_image and file_read it to look again.'
    );
  }
  const reason = [...new Set(failures)].join('; ');
  return (
    `${shown.length > 0 ? `Attached for you: ${shown.join(', ')}. ` : ''}` +
    `You could not be shown ${shown.length > 0 ? 'the rest' : 'the result'}: ${reason}. ` +
    'Do not describe what you have not seen - ask the user if you need to know.'
  );
}

/** The extensions a saved image may carry, by the type its bytes actually are. */
const EXTENSIONS_BY_TYPE: Record<string, readonly string[]> = {
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/webp': ['.webp'],
};

interface SavePlan {
  id: string;
  source: string;
  target: string;
  size: number;
  /** Set when the requested name was corrected to the image's real type. */
  renamed?: string;
}

/**
 * Worked out the same way at approval and at run time, like every write here: the target is
 * proven inside a granted, unprotected folder, its extension is made to match the bytes (a viewer
 * or slicer trusts the name), and an existing file is refused rather than replaced - a generated
 * image never needs to overwrite anything, so the safe answer is the only one offered.
 */
async function planSave(input: Record<string, unknown>, context: ToolContext): Promise<SavePlan> {
  const media = requireMedia(context);
  const generated = await locateGeneratedImage(requireString(input, 'id'), context, media.store);
  const requested = requireString(input, 'path');

  // The bytes decide the type: the stored content type is whatever the server labelled it.
  const type = sniffImageType(await readFile(generated.path)) ?? generated.mimeType;
  const allowed = EXTENSIONS_BY_TYPE[type] ?? [];
  if (allowed.length === 0) throw new Error('This image is not PNG, JPEG or WebP, so it cannot be saved.');
  const extension = extname(requested);
  const matches = allowed.includes(extension.toLowerCase());
  const corrected = matches
    ? requested
    : `${extension ? requested.slice(0, -extension.length) : requested}${allowed[0]}`;

  const target = await resolveWritablePath(corrected, context);
  if (await exists(target)) {
    throw new Error(`${target} already exists. Choose a new path; a generated image never replaces a file.`);
  }
  return {
    id: generated.id,
    source: generated.path,
    target,
    size: generated.size,
    ...(matches ? {} : { renamed: corrected }),
  };
}

/**
 * Show the saved image again. A tool's image reaches the model only in the reply it ran in, and
 * the save usually comes in a later turn than the generation (the user picks one, then asks for a
 * model), so without this the agent would be working from memory of a picture it can no longer see.
 */
async function showSaved(context: ToolContext, target: string): Promise<string> {
  const bytes = await readFile(target);
  const type = sniffImageType(bytes);
  const shown = type ? showImage(context, bytes, type) : { ok: false as const, reason: 'it is not a readable image' };
  if (shown.ok) return `You see it below this result in this reply only; read ${target} with file_read to look again.`;
  return `You could not be shown it: ${shown.reason}. Do not describe what you have not seen.`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export const saveGeneratedImageTool: ToolDefinition = {
  schema: {
    name: 'save_generated_image',
    description: [
      'Copy an image generate_image made in THIS conversation into the project, so it outlives the',
      'conversation: a reference to model from, an asset, a texture. Free - nothing is generated again.',
      "The extension is set to the image's real type, and an existing file is never replaced.",
      'Save the one the user chose, not every variation. The result shows you the saved image again.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'An image id generate_image reported in this conversation.' },
        path: {
          type: 'string',
          description: 'Where to save it, inside the shared folders, e.g. "refs/lantern.png". Must not exist yet.',
        },
      },
      required: ['id', 'path'],
      additionalProperties: false,
    },
  },

  async approval(input, context) {
    const plan = await planSave(input, context);
    return {
      detail: `Save the generated image ${plan.id} (${formatBytes(plan.size)}) as ${plan.target}.`,
      key: `save_generated_image:${plan.id}:${plan.target}`,
    } satisfies ApprovalPrompt;
  },

  async run(input, context) {
    const plan = await planSave(input, context);
    return withPathLock(await realpathNearest(plan.target), async () => {
      if (context.signal.aborted) throw new Error('The turn was stopped before the image was saved.');
      context.beginWrite?.();
      // The target is proven inside a granted root, so every parent this creates is inside it too.
      await mkdir(dirname(plan.target), { recursive: true });
      // COPYFILE_EXCL fails on a file that appeared since planning, rather than replacing it.
      await copyFile(plan.source, plan.target, constants.COPYFILE_EXCL);
      recordRecentFile(context, plan.target);
      await recordSessionWrite(context, plan.target);
      const renamed = plan.renamed ? " The name was corrected to match the image's type." : '';
      const seen = await showSaved(context, plan.target);
      return `Saved ${plan.id} as ${plan.target} (${formatBytes(plan.size)}).${renamed} ${seen}`;
    });
  },
};

/** Shared by the three Audio-tag tools: report the media, then say what happened. */
function describeAudio(context: ToolContext, outcome: AudioOutcome, what: string): string {
  context.report?.media(outcome.media);
  if (outcome.notice) context.report?.notice(outcome.notice);

  return [
    `Generated ${what} (${outcome.media.mimeType}, ${formatBytes(outcome.media.byteLength)}) and gave the user a player for it.`,
    outcome.notice ? outcome.notice.text : '',
    outcome.fabFileId ? `Saved to the file browser as ${outcome.fabFileId}.` : '',
    'You cannot hear it; do not claim to have checked how it sounds.',
  ]
    .filter(Boolean)
    .join(' ');
}

function audioDeps(context: ToolContext, media: MediaContext): AudioDeps {
  return { client: media.client, store: media.store, sessionId: context.sessionId ?? '' };
}

export const generateSpeechTool: ToolDefinition = {
  schema: {
    name: 'generate_speech',
    description:
      'Read text aloud using the Bike4Mind server text-to-speech, and give the user a player for it. ' +
      'Costs the user credits. If the chosen provider has no key on this server, another one is ' +
      'substituted and the user is told.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The text to speak.' },
        provider: { type: 'string', enum: ['openai', 'elevenlabs'], description: 'Defaults to openai.' },
        voice: { type: 'string', description: 'Provider voice id. Omit for the account or provider default.' },
        format: {
          type: 'string',
          enum: ['mp3', 'wav', 'opus', 'aac', 'flac'],
          description: 'Output container. Defaults to mp3.',
        },
      },
      required: ['text'],
    },
  },

  approval(input) {
    const text = requireString(input, 'text');
    const provider = (optionalString(input, 'provider') ?? DEFAULT_TTS_PROVIDER) as VoiceGenerationVendor;
    const voice = optionalString(input, 'voice');

    return {
      detail:
        `Speak ${text.length} characters with ${provider}${voice ? ` (voice ${voice})` : ''}.\n` +
        'This spends credits on your Bike4Mind account.\n\n' +
        excerpt(text),
      key: `generate_speech:${provider}:${voice ?? ''}:${text}`,
    } satisfies ApprovalPrompt;
  },

  async run(input, context) {
    const media = requireMedia(context);
    const text = requireString(input, 'text');
    const provider = (optionalString(input, 'provider') ?? DEFAULT_TTS_PROVIDER) as VoiceGenerationVendor;

    // Checked here as well as on the server so an over-long request is refused before the user
    // is asked to approve a spend that would 422 anyway.
    const limit = TTS_MAX_INPUT_CHARS[provider];
    if (limit && text.length > limit) {
      throw new Error(`That is ${text.length} characters; ${provider} accepts at most ${limit}. Shorten it.`);
    }

    return reporting(context, async () => {
      const outcome = await synthesizeSpeech(
        {
          text,
          provider,
          ...(optionalString(input, 'voice') ? { voice: optionalString(input, 'voice') } : {}),
          ...(optionalString(input, 'format')
            ? {
                format: optionalString(input, 'format') as NonNullable<
                  Parameters<typeof synthesizeSpeech>[0]['format']
                >,
              }
            : {}),
        },
        audioDeps(context, media)
      );
      return describeAudio(context, outcome, 'speech');
    });
  },
};

export const generateSoundEffectTool: ToolDefinition = {
  schema: {
    name: 'generate_sound_effect',
    description:
      'Generate a short sound effect from a text description and give the user a player for it. ' +
      'Costs the user credits. Requires an ElevenLabs key on the server.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'What the sound should be, e.g. "heavy wooden door creaking open".' },
        durationSeconds: { type: 'number', description: 'Clip length, 0.5-30. Omit to let the provider choose.' },
        promptInfluence: { type: 'number', description: 'Prompt fidelity, 0 (loose) to 1 (strict).' },
      },
      required: ['text'],
    },
  },

  approval(input) {
    const text = requireString(input, 'text');
    const seconds = optionalNumber(input, 'durationSeconds');

    return {
      detail:
        `Generate a sound effect${seconds ? ` of about ${seconds}s` : ''} with elevenlabs.\n` +
        'This spends credits on your Bike4Mind account.\n\n' +
        excerpt(text),
      key: `generate_sound_effect:${seconds ?? ''}:${text}`,
    } satisfies ApprovalPrompt;
  },

  async run(input, context) {
    const media = requireMedia(context);

    return reporting(context, async () => {
      const outcome = await generateSoundEffect(
        {
          provider: 'elevenlabs',
          text: requireString(input, 'text'),
          ...(optionalNumber(input, 'durationSeconds') !== undefined
            ? { durationSeconds: optionalNumber(input, 'durationSeconds') }
            : {}),
          ...(optionalNumber(input, 'promptInfluence') !== undefined
            ? { promptInfluence: optionalNumber(input, 'promptInfluence') }
            : {}),
        },
        audioDeps(context, media)
      );
      return describeAudio(context, outcome, 'a sound effect');
    });
  },
};

/**
 * The model for a song. The server lists only models this caller can use, so the pick skips the
 * non-production test provider - preview, dev and staging register it next to the real ones, and
 * its first non-preview entry would otherwise be a deterministic test tone - and then any
 * provider-labelled preview, which can be retired at short notice. Each falls back only when
 * nothing else is offered.
 */
async function resolveMusicModel(media: MediaContext): Promise<PublicMusicModel> {
  const offered = await media.client.listMusicModels();
  const real = offered.filter(candidate => candidate.provider !== 'test');
  const pool = real.length > 0 ? real : offered;
  const model = pool.find(candidate => !candidate.preview) ?? pool[0];
  if (!model) throw new MediaToolError('No music models are available on this server.');
  return model;
}

function describeMusicLength(durationSeconds: number | undefined): string {
  return durationSeconds === undefined ? 'a track of the default length' : `${durationSeconds}s of music`;
}

function planMusic(
  model: PublicMusicModel,
  durationSeconds: number | undefined,
  instrumental: boolean | undefined
): MusicPlan {
  return planMusicRequest(model, {
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(instrumental !== undefined ? { instrumental } : {}),
  });
}

function optionalDurationSeconds(input: Record<string, unknown>): number | undefined {
  const value = optionalNumber(input, 'durationSeconds');
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error('"durationSeconds" must be a positive whole number of seconds.');
  }
  return value;
}

export const generateMusicTool: ToolDefinition = {
  schema: {
    name: 'generate_music',
    description:
      'Generate a song or background-music track from a text prompt and give the user a player for it. ' +
      'Costs the user credits. It renders as a background job on the server, usually in under a couple ' +
      "of minutes, and the song is also saved to the user's Files.",
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The track to generate, e.g. "calm lo-fi study beat".' },
        durationSeconds: {
          type: 'number',
          description: "Track length in whole seconds. Omit for the model's default length.",
        },
        instrumental: { type: 'boolean', description: 'true for no vocals.' },
      },
      required: ['prompt'],
    },
  },

  async approval(input, context) {
    const prompt = requireString(input, 'prompt');
    const durationSeconds = optionalDurationSeconds(input);
    const instrumental = typeof input.instrumental === 'boolean' ? input.instrumental : undefined;
    const model = await resolveMusicModel(requireMedia(context));
    const { effectiveSeconds, estimatedCredits } = planMusic(model, durationSeconds, instrumental);

    return {
      detail:
        `Generate ${effectiveSeconds}s of music with ${model.display_name}.\n` +
        `Estimated cost: about ${formatCredits(estimatedCredits)} credits. ` +
        'This spends credits on your Bike4Mind account.\n\n' +
        excerpt(prompt),
      key: `generate_music:${model.id}:${durationSeconds ?? 'default'}:${instrumental ?? 'default'}:${prompt}`,
    } satisfies ApprovalPrompt;
  },

  async run(input, context) {
    const media = requireMedia(context);
    const prompt = requireString(input, 'prompt');
    const durationSeconds = optionalDurationSeconds(input);
    const instrumental = typeof input.instrumental === 'boolean' ? input.instrumental : undefined;

    return reporting(context, async () => {
      const model = await resolveMusicModel(media);
      planMusic(model, durationSeconds, instrumental);
      context.report?.progress('Rendering the song...');
      const outcome = await generateMusic(
        {
          model: model.id,
          prompt,
          ...(durationSeconds !== undefined ? { durationSeconds } : {}),
          ...(instrumental !== undefined ? { instrumental } : {}),
        },
        audioDeps(context, media),
        // Per call, so a retried submit of this call returns its job instead of starting a second bill.
        { signal: context.signal, idempotencyKey: `desktop-music:${context.callId ?? randomUUID()}` }
      );
      return describeAudio(context, outcome, describeMusicLength(durationSeconds));
    });
  },
};

/** Credits as the approval card and the result text say them. */
function formatCredits(credits: number): string {
  return credits.toLocaleString('en-US');
}

function optionalSetting(input: Record<string, unknown>, key: string): string | undefined {
  return optionalString(input, key)?.trim() || undefined;
}

interface VideoCall {
  plan: VideoPlan;
  image: InputImage | undefined;
}

/**
 * Everything the approval card states, worked out the same way at approval and at run time:
 * the model resolved against what the server offers now, the settings filled from its defaults
 * and checked with the shared validator, the input image resolved within the shared folders.
 * Re-done at run time because a folder can be revoked, or the server's list change, while the
 * card is on screen.
 */
async function prepareVideo(input: Record<string, unknown>, context: ToolContext): Promise<VideoCall> {
  const media = requireMedia(context);
  const model = resolveVideoModel(await media.listVideoModels(), optionalString(input, 'model'));
  const image = await resolveInputImage(
    optionalString(input, 'inputGeneratedImage'),
    optionalString(input, 'inputImagePath'),
    context,
    media.store
  );
  const plan = planVideoRequest(model, {
    prompt: requireString(input, 'prompt'),
    durationSeconds: optionalNumber(input, 'durationSeconds'),
    aspectRatio: optionalSetting(input, 'aspectRatio'),
    resolution: optionalSetting(input, 'resolution'),
    withImage: !!image,
  });
  return { plan, image };
}

function describeSettings({ request, model }: VideoPlan): string {
  return `a ${request.durationSeconds}s ${request.aspectRatio} ${request.resolution} video with ${model.display_name}`;
}

/**
 * The tool's schema for this turn, built from the models the server offers right now - the same
 * thing the web chat's tool does, so the model can only name a model it may use.
 */
export function generateVideoSchema(models: readonly VideoModel[]): ToolSchema {
  const union = <T extends string>(ordered: readonly T[], pick: (model: VideoModel) => readonly string[]): T[] =>
    ordered.filter(value => models.some(model => pick(model).includes(value)));
  return {
    name: 'generate_video',
    description: [
      'Start generating a short video clip on the Bike4Mind server. Costs the user credits.',
      'Returns as soon as the job is queued: the clip renders in the background and appears in the conversation as a',
      'card the user can play. You do not receive the video and are not told when it finishes - do not wait for it,',
      'poll for it, or promise a result time beyond the estimate. Settings a model does not support are refused, not',
      'adjusted. Available models:',
      ...models.map(model => `- ${describeVideoModel(model)}`),
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What the clip should show.' },
        model: {
          type: 'string',
          enum: models.map(model => model.id),
          description: 'Video model id. Omit for this deployment default.',
        },
        durationSeconds: {
          type: 'number',
          description: 'Clip length in seconds; must fit the chosen model. Omit for its default.',
        },
        aspectRatio: { type: 'string', enum: union(ASPECT_RATIOS, model => model.aspect_ratios) },
        resolution: { type: 'string', enum: union(RESOLUTION_TIERS, model => model.resolutions) },
        inputGeneratedImage: {
          type: 'string',
          description:
            'Animate an image generate_image made earlier in THIS conversation (image-to-video): pass the exact id it ' +
            'reported. Set this or inputImagePath, never both. Omit both for text-to-video.',
        },
        inputImagePath: {
          type: 'string',
          description:
            'Animate a PNG, JPEG or WebP file inside the shared folders (image-to-video). It is uploaded first.',
        },
      },
      required: ['prompt'],
    },
  };
}

export const generateVideoTool: ToolDefinition = {
  // Replaced per turn by generateVideoSchema; this copy is only what findTool resolves the name with.
  schema: generateVideoSchema([]),

  async approval(input, context) {
    const { plan, image } = await prepareVideo(input, context);
    const { request, model, estimatedCredits } = plan;
    const cost =
      estimatedCredits === null
        ? 'Its cost could not be estimated here.'
        : `Estimated cost: about ${formatCredits(estimatedCredits)} credits.`;
    const source = image
      ? `Animates ${image.kind === 'generated' ? 'the generated image' : image.path}, which is uploaded to your Bike4Mind files first.\n`
      : '';

    return {
      detail:
        `Generate ${describeSettings(plan)} (${model.id}).\n` +
        `${cost} This spends credits on your Bike4Mind account; a failed or cancelled job is not charged.\n` +
        source +
        '\n' +
        excerpt(request.prompt),
      key:
        `generate_video:${model.id}:${request.durationSeconds}:${request.aspectRatio}:${request.resolution}:` +
        `${image ? `${image.kind}:${image.path}` : ''}:${request.prompt}`,
    } satisfies ApprovalPrompt;
  },

  async run(input, context) {
    const media = requireMedia(context);
    const { videoJobs } = media;
    const sessionId = context.sessionId;
    if (!videoJobs || !sessionId) throw new Error('Video jobs cannot be followed here, so none was started.');
    const { plan, image } = await prepareVideo(input, context);
    const progress = (text: string) => context.report?.progress(text);

    return reporting(context, async () => {
      const inputImageFileId = image
        ? await uploadInputImage(image, media.client, context.signal, progress)
        : undefined;
      if (context.signal.aborted) throw new MediaToolError('The generation was stopped.');

      progress('Starting the video job...');
      const { request, model, estimatedCredits } = plan;
      const callId = context.callId ?? randomUUID();
      const job = await media.client.createVideoGeneration(
        {
          model: model.id,
          prompt: request.prompt,
          mode: request.mode,
          duration_seconds: request.durationSeconds,
          aspect_ratio: request.aspectRatio,
          resolution: request.resolution,
          ...(inputImageFileId ? { input_image_file_id: inputImageFileId } : {}),
        },
        // Per call, so a retried submit of this call returns its job instead of starting a second bill.
        `desktop-video:${callId}`
      );
      await videoJobs.track({
        sessionId,
        callId,
        job,
        modelName: model.display_name,
        estimatedCredits: estimatedCredits ?? 0,
      });

      const reserved = job.credits.reserved ?? estimatedCredits;
      const render = typicalRenderSeconds(model.id);
      return [
        `Started video job ${job.id}: ${describeSettings(plan)}` +
          (reserved !== null ? `, ${formatCredits(reserved)} credits reserved.` : '.'),
        `It renders on the server in the background${render ? ` (typically about ${render}s)` : ''} and appears in this`,
        'conversation as a card the user can play, cancel or save. You will not see it and will not be told when it',
        'finishes: do not wait for it, check on it, or promise a time beyond that estimate.',
      ].join(' ');
    });
  },
};
