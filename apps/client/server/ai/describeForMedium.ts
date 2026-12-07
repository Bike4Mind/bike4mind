import { z } from 'zod';
import type { IMessage, MediumDescriptionParams, MediumDescriptionTarget } from '@bike4mind/common';
import { MediumDescriptionParamsSchema } from '@bike4mind/common';
import { meterCompletionBackend, type CompletionMeter } from '@bike4mind/services';
import {
  OperationsModelService,
  OperationsModelUnavailableError,
} from '@bike4mind/server-utils/services/operationsModelService';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import {
  createRequestCompletionMeter,
  type MeteredRequest,
} from '@bike4mind/server-utils/billing/meterPlatformCompletion';

// A draft prompt plus a few params is short; the cap keeps one call from running away.
const DESCRIBE_MAX_TOKENS = 600;
// Larger images are described from metadata instead of being inlined into the model request.
export const MAX_DESCRIBE_IMAGE_BYTES = 5 * 1024 * 1024;
const VISION_IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

export type SourceKind = 'image' | 'video' | 'music';

/** Which params each target understands; anything else the model volunteers is dropped. */
const PARAMS_FOR_TARGET: Record<MediumDescriptionTarget, ReadonlyArray<keyof MediumDescriptionParams>> = {
  image: ['mood', 'aspect_ratio'],
  video: ['mood', 'aspect_ratio', 'duration_seconds'],
  music: ['mood', 'tempo_bpm', 'duration_seconds'],
};

export type DescribeSourceFile = {
  fileName: string;
  mimeType: string;
  notes?: string;
  /** Signed read URL; absent while moderation withholds the bytes. */
  fileUrl?: string;
};

export type MediumDraft = { prompt: string; params: MediumDescriptionParams };

/** The source is not an image, video or audio file. */
export class UnsupportedSourceError extends Error {
  constructor(mimeType: string) {
    super(`Cannot describe a ${mimeType || 'file of unknown type'}: expected an image, video or audio file`);
    this.name = 'UnsupportedSourceError';
  }
}

export class DescribeProviderUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('Failed to initialize LLM', { cause });
    this.name = 'DescribeProviderUnavailableError';
  }
}

/** The model call failed or returned no draft; the original error rides along as `cause`. */
export class DescribeFailedError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'DescribeFailedError';
  }
}

export const sourceKindOf = (mimeType: string): SourceKind => {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'music';
  throw new UnsupportedSourceError(mimeType);
};

const MEDIUM_LABEL: Record<SourceKind, string> = { image: 'an image', video: 'a video', music: 'a piece of music' };
const PARAM_GUIDE: Record<MediumDescriptionTarget, string> = {
  image: '"mood" (a word or short phrase), "aspect_ratio" (one of 1:1, 16:9, 9:16, 4:3, 3:4)',
  video:
    '"mood" (a word or short phrase), "aspect_ratio" (one of 1:1, 16:9, 9:16, 4:3, 3:4), ' +
    '"duration_seconds" (a number)',
  music: '"mood" (a word or short phrase), "tempo_bpm" (an integer), "duration_seconds" (a number)',
};

export const buildDescribeInstructions = (
  source: SourceKind,
  target: MediumDescriptionTarget,
  file: DescribeSourceFile,
  sourcePrompt: string | undefined,
  inspectsPixels: boolean
): string => {
  const known = [
    `File name: ${file.fileName}`,
    file.notes ? `Notes: ${file.notes}` : undefined,
    sourcePrompt ? `Prompt that made it: ${sourcePrompt}` : undefined,
  ].filter((line): line is string => Boolean(line));
  const evidence = inspectsPixels
    ? 'The attached image is the source. Describe what you see.'
    : 'You cannot see or hear the source itself, so work only from what is known about it below.';
  return `You help a creator turn ${MEDIUM_LABEL[source]} into ${MEDIUM_LABEL[target]}.
${evidence}

Known about the source:
${known.join('\n')}

Write a prompt, in the creator's voice, for a generator of ${MEDIUM_LABEL[target]} that captures the source's subject, mood and style. Also suggest params: ${PARAM_GUIDE[target]}.

Reply with only this JSON wrapped in tags:
<medium_draft>
{"prompt": "...", "params": {}}
</medium_draft>`;
};

const DraftSchema = z.object({ prompt: z.string(), params: MediumDescriptionParamsSchema.partial().optional() });

/**
 * Reads the model's tagged JSON. A reply that is not valid JSON is kept as the prompt alone, so a
 * usable draft is never thrown away over formatting.
 */
export const parseDraft = (raw: string, target: MediumDescriptionTarget): MediumDraft | undefined => {
  const body = raw.match(/<medium_draft>([\s\S]*?)<\/medium_draft>/)?.[1]?.trim() ?? raw.trim();
  if (!body) return undefined;
  let candidate: unknown;
  try {
    candidate = JSON.parse(body);
  } catch {
    return { prompt: body, params: {} };
  }
  const draft = DraftSchema.safeParse(candidate);
  if (!draft.success) return { prompt: body, params: {} };
  const prompt = draft.data.prompt.trim();
  if (!prompt) return undefined;
  const params: MediumDescriptionParams = {};
  for (const key of PARAMS_FOR_TARGET[target]) {
    const value = draft.data.params?.[key];
    if (value !== undefined) Object.assign(params, { [key]: value });
  }
  return { prompt, params };
};

/** Inlines the image as a data URL; undefined when it cannot or should not be sent. */
export const loadImageDataUrl = async (file: DescribeSourceFile): Promise<string | undefined> => {
  if (!file.fileUrl || !VISION_IMAGE_MIME_TYPES.has(file.mimeType)) return undefined;
  const response = await fetch(file.fileUrl);
  if (!response.ok) return undefined;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength > MAX_DESCRIBE_IMAGE_BYTES) return undefined;
  return `data:${file.mimeType};base64,${bytes.toString('base64')}`;
};

/**
 * Drafts a prompt and suggested params for `target` from `file`. An image is shown to the model when
 * it is vision-capable; video and audio are described from their name, notes and `sourcePrompt`
 * because no adapter accepts those bytes. The call is credit-metered against the caller. Throws
 * UnsupportedSourceError, DescribeProviderUnavailableError or DescribeFailedError; a billing
 * refusal (422 insufficient_credits) propagates as itself.
 */
export const describeForMedium = async (
  input: { file: DescribeSourceFile; target: MediumDescriptionTarget; sourcePrompt?: string },
  req: MeteredRequest
): Promise<MediumDraft> => {
  const { file, target, sourcePrompt } = input;
  const source = sourceKindOf(file.mimeType);
  assertAiAccessAllowed(req.user);

  let operationsModel;
  try {
    operationsModel = await OperationsModelService.getOperationsModel({ endUserId: req.user?.id });
  } catch (error) {
    if (error instanceof OperationsModelUnavailableError) throw new DescribeProviderUnavailableError(error);
    throw error;
  }
  const { modelId, modelInfo } = operationsModel;

  const imageUrl = source === 'image' && modelInfo.supportsVision ? await loadImageDataUrl(file) : undefined;
  const instructions = buildDescribeInstructions(source, target, file, sourcePrompt, imageUrl !== undefined);
  const messages: IMessage[] = [
    {
      role: 'user',
      content: imageUrl
        ? [
            { type: 'image_url', image_url: { url: imageUrl } },
            { type: 'text', text: instructions },
          ]
        : instructions,
    },
  ];

  // The meter throws its refusal from inside llm.complete; remember it so the catch can tell a billing
  // refusal (the caller's 422) from a provider failure.
  let billingRefusal: unknown;
  const requestMeter = createRequestCompletionMeter(req, 'medium description', { systemModel: true });
  const meter: CompletionMeter = async (...args) => {
    try {
      return await requestMeter(...args);
    } catch (error) {
      billingRefusal = error;
      throw error;
    }
  };
  const llm = meterCompletionBackend(operationsModel.llm, meter, modelInfo);

  let reply = '';
  try {
    await llm.complete(modelId, messages, { stream: false, maxTokens: DESCRIBE_MAX_TOKENS }, async chunks => {
      if (chunks[0]) reply = chunks[0];
    });
  } catch (error) {
    if (error === billingRefusal) throw error;
    throw new DescribeFailedError(error instanceof Error ? error.message : 'Medium description failed', error);
  }

  const draft = parseDraft(reply, target);
  if (!draft) throw new DescribeFailedError('The model returned no draft');
  return draft;
};
