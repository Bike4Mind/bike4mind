import { z } from 'zod';
import {
  DECISION_MODEL_CATALOG,
  DECISION_MODEL_IDS,
  type DecisionModelId,
  type DecisionQuestion,
  type RawDecisionAnswer,
} from '@bike4mind/common';
import { readJson } from '../../generationProviders/http';
import { classifyStatus, parseRetryAfterMs, postJson } from '../http';
import {
  DecisionProviderError,
  type DecisionProvider,
  type DecisionProviderContext,
  type DecisionProviderRequest,
  type ProviderDecision,
  type ResolvedDecisionInput,
  type ResolvedDecisionInputPart,
} from '../types';

/** The vendors that serve `POST /v1/systemone`. */
export const SYSTEMONE_VENDORS = ['typesafe', 'subq'] as const;
export type SystemOneVendor = (typeof SYSTEMONE_VENDORS)[number];

type VendorProfile = {
  /** Named in error messages and logs. */
  label: string;
  defaultBaseUrl: string;
  acceptsImages: boolean;
  /** Sends `store: false`, so the vendor keeps no copy of the caller's inputs or outputs. */
  optOutOfStorage: boolean;
  /** The vendor uses 413 for requests above its body size limit. */
  bodyTooLargeIsCallerError: boolean;
};

export const SYSTEMONE_VENDOR_PROFILES: Record<SystemOneVendor, VendorProfile> = {
  // Jev (docs.typesafe.ai). SYSTEMONE_BASE_URL can point it at a self-hosted deployment such as Laya.
  typesafe: {
    label: 'TypeSafe',
    defaultBaseUrl: 'https://api.typesafe.ai',
    acceptsImages: false,
    optOutOfStorage: false,
    bodyTooLargeIsCallerError: false,
  },
  // Snap (docs.subq.ai/endpoints/decisions-api).
  subq: {
    label: 'SubQ',
    defaultBaseUrl: 'https://api.subq.ai',
    acceptsImages: true,
    optOutOfStorage: true,
    bodyTooLargeIsCallerError: true,
  },
};

// SubQ's image rules (docs.subq.ai/endpoints/decisions-api#images). The catalog's dimension cap keeps a resized PNG or
// JPEG far below these, so they guard a WebP (which is not resized) and catch a drifted catalog before the vendor does.
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_IMAGES = 16;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 23 * 1024 * 1024;

const isSystemOneVendor = (value: string): value is SystemOneVendor =>
  (SYSTEMONE_VENDORS as readonly string[]).includes(value);

/** The vendor serving a systemOne catalog model. */
export const systemOneVendorOf = (model: DecisionModelId): SystemOneVendor => {
  const { provider, protocol } = DECISION_MODEL_CATALOG[model];
  if (protocol !== 'systemOne' || !isSystemOneVendor(provider)) {
    throw new DecisionProviderError('upstream', `${model} is not a systemOne model`);
  }
  return provider;
};

const SYSTEMONE_MODELS = DECISION_MODEL_IDS.filter(id => DECISION_MODEL_CATALOG[id].protocol === 'systemOne');

const ProbabilityMapSchema = z.record(z.string(), z.number());

// Loose: the vendor adds fields (legend, confidence) freely; we read only what we normalize. Its `confidence` is
// ignored because B4M computes one for every model from the probabilities.
const SystemOneAnswerSchema = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('noul'), noul: z.number() }),
  z.looseObject({ type: z.literal('choice'), probabilities: ProbabilityMapSchema }),
  z.looseObject({ type: z.literal('score'), probabilities: ProbabilityMapSchema }),
]);
type SystemOneAnswer = z.infer<typeof SystemOneAnswerSchema>;

const TokenCountSchema = z.number().int().nonnegative();

const SystemOneResponseSchema = z.looseObject({
  model: z.string(),
  answers: z.record(z.string(), SystemOneAnswerSchema),
  usage: z.looseObject({
    input_tokens: TokenCountSchema,
    output_tokens: TokenCountSchema,
  }),
});

// Even requests with images can omit this breakdown. The default input rate applies in that case.
const SubqInputTokenDetailsSchema = z
  .looseObject({ multimodal_tokens: z.looseObject({ image: TokenCountSchema.optional() }).optional() })
  .optional();

// Invalid requests come back as either `{ detail: { error_type, message } }` or `{ detail: string }`.
const SystemOneErrorSchema = z.looseObject({
  detail: z.union([z.string(), z.looseObject({ error_type: z.string().optional(), message: z.string() })]),
});

export const UNKNOWN_MODEL_PREFIX = 'Unknown model';

/** The vendor's own wording from either error envelope, or undefined when the body fits neither. */
export const readSystemOneErrorMessage = (body: unknown): string | undefined => {
  const parsed = SystemOneErrorSchema.safeParse(body);
  if (!parsed.success) return undefined;
  const { detail } = parsed.data;
  return typeof detail === 'string' ? detail : detail.message;
};

/** The vendor's `error_type`, when the body uses the structured envelope. */
export const readSystemOneErrorType = (body: unknown): string | undefined => {
  const parsed = SystemOneErrorSchema.safeParse(body);
  if (!parsed.success || typeof parsed.data.detail === 'string') return undefined;
  return parsed.data.detail.error_type;
};

type SystemOneQuestion =
  | { type: 'noul'; instructions: string }
  | { type: 'choice'; instructions: string; criteria: Record<string, string | null> }
  | { type: 'score'; instructions: string; criteria: string[] };

const toSystemOneQuestion = (question: DecisionQuestion): SystemOneQuestion => {
  switch (question.type) {
    case 'predicate':
      return { type: 'noul', instructions: question.instructions };
    case 'choice':
      return {
        type: 'choice',
        instructions: question.instructions,
        criteria: Object.fromEntries(question.choices.map(({ value, description }) => [value, description ?? null])),
      };
    case 'score':
      return {
        type: 'score',
        instructions: question.instructions,
        criteria: question.levels.map(({ label, description }) => description ?? label),
      };
  }
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

type TextPart = Exclude<ResolvedDecisionInputPart, { type: 'image' }>;
type ImagePart = Extract<ResolvedDecisionInputPart, { type: 'image' }>;

// State is a string, a JSON object, or an array of text values. Only a lone json object is sent as the state itself;
// any other json value (array, number, ...) would not be valid, so it travels serialized in the list. Images never
// reach the state: they travel in `images`, and the text parts alone form the state.
const toState = (parts: readonly TextPart[]): unknown => {
  const [only] = parts;
  if (parts.length === 1 && only.type === 'json' && isPlainObject(only.json)) return only.json;
  return parts.map(part => (part.type === 'text' ? part.text : JSON.stringify(part.json)));
};

type SystemOneImage = { mediaType: string; base64: string };

const decodedByteLength = (base64: string): number => {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
};

// The resolver hands every image over as `data:<mediaType>;base64,<payload>`; the vendor wants the payload bare.
const toSystemOneImage = (part: ImagePart, param: string, label: string): SystemOneImage => {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(part.dataUrl);
  if (!match) {
    throw new DecisionProviderError('invalid_request', 'Images must be base64 data URLs.', { param });
  }
  const [, mediaType, base64] = match;
  if (!IMAGE_MEDIA_TYPES.has(mediaType)) {
    throw new DecisionProviderError('invalid_request', `${label} models accept PNG, JPEG or WebP images only.`, {
      param,
    });
  }
  if (decodedByteLength(base64) > MAX_IMAGE_BYTES) {
    throw new DecisionProviderError('invalid_request', `${label} models accept images up to 4 MiB each.`, { param });
  }
  return { mediaType, base64 };
};

type SplitInput = { state: unknown; images: SystemOneImage[] };

const splitInput = (input: ResolvedDecisionInput, vendor: SystemOneVendor): SplitInput => {
  if (typeof input === 'string') return { state: input, images: [] };
  const { label, acceptsImages } = SYSTEMONE_VENDOR_PROFILES[vendor];
  const textParts: TextPart[] = [];
  const images: SystemOneImage[] = [];
  for (const [index, part] of input.entries()) {
    if (part.type !== 'image') {
      textParts.push(part);
      continue;
    }
    if (!acceptsImages) throw new DecisionProviderError('invalid_request', `${label} models accept text only`);
    images.push(toSystemOneImage(part, `input[${index}]`, label));
  }
  if (images.length > MAX_IMAGES) {
    throw new DecisionProviderError('invalid_request', `${label} models accept at most ${MAX_IMAGES} images.`);
  }
  const totalBytes = images.reduce((sum, image) => sum + decodedByteLength(image.base64), 0);
  if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
    throw new DecisionProviderError('invalid_request', `${label} models accept at most 23 MiB of images per request.`);
  }
  return { state: toState(textParts), images };
};

const upstreamMismatch = (label: string, message: string): DecisionProviderError =>
  new DecisionProviderError('upstream', `unexpected ${label} response: ${message}`);

// The vendor returns probability keys in arbitrary order, so they are read back by the request's own keys. A missing
// or extra key means the vendor answered a different question than we asked.
const readProbabilities = (
  label: string,
  name: string,
  probabilities: Readonly<Record<string, number>>,
  expectedKeys: readonly string[]
): number[] => {
  const received = Object.keys(probabilities);
  const missing = expectedKeys.filter(key => !Object.hasOwn(probabilities, key));
  if (missing.length > 0 || received.length !== expectedKeys.length) {
    throw upstreamMismatch(label, `answer ${name} has probability keys that do not match the question`);
  }
  return expectedKeys.map(key => probabilities[key]);
};

const toRawAnswer = (
  label: string,
  question: DecisionQuestion,
  answer: SystemOneAnswer | undefined
): RawDecisionAnswer => {
  if (!answer) throw upstreamMismatch(label, `no answer for question ${question.name}`);
  const expectedType = question.type === 'predicate' ? 'noul' : question.type;
  if (answer.type !== expectedType) {
    throw upstreamMismatch(label, `answer ${question.name} is a ${answer.type}, expected ${expectedType}`);
  }
  if (answer.type === 'noul') return { type: 'predicate', probability: answer.noul };
  if (question.type === 'choice' && answer.type === 'choice') {
    const values = question.choices.map(choice => choice.value);
    const ordered = readProbabilities(label, question.name, answer.probabilities, values);
    return { type: 'choice', probabilities: Object.fromEntries(values.map((value, index) => [value, ordered[index]])) };
  }
  if (question.type === 'score' && answer.type === 'score') {
    const indices = question.levels.map((_level, index) => String(index));
    return {
      type: 'score',
      probabilities: { ...readProbabilities(label, question.name, answer.probabilities, indices) },
    };
  }
  throw upstreamMismatch(label, `answer ${question.name} does not fit its question`);
};

// Match model errors at the start of the message so a question or choice mentioned in a validation error cannot
// be mistaken for a vendor model ID.
const NOT_A_DECISION_MODEL = /^(?:unknown model|not a decision model|model\b.*(?:not a decision model|not found))\b/i;
const CONTEXT_OVERFLOW = /\b(?:context (?:length|window|limit)|token limit|too many (?:input )?tokens)\b/i;

/** True when the vendor says the model id itself is unknown: catalog drift on our side, never the caller's fault. */
export const isUnknownModelRejection = (vendor: SystemOneVendor, body: unknown): boolean => {
  const message = readSystemOneErrorMessage(body);
  if (message === undefined) return false;
  return vendor === 'typesafe' ? message.startsWith(UNKNOWN_MODEL_PREFIX) : NOT_A_DECISION_MODEL.test(message);
};

const toProviderError = (vendor: SystemOneVendor, response: Response, body: unknown): DecisionProviderError => {
  const { label, bodyTooLargeIsCallerError } = SYSTEMONE_VENDOR_PROFILES[vendor];
  const status = response.status;
  const details = { status, retryAfterMs: parseRetryAfterMs(response.headers), raw: body };
  // 402 is an account with no credits: the configured credential cannot be used, as with a 401 or 403.
  if (vendor === 'subq' && status === 402) {
    return new DecisionProviderError('rejected_key', 'SubQ reports no credits (402)', details);
  }
  const kind = classifyStatus(status);
  if (kind !== 'client_error') return new DecisionProviderError(kind, `${label} returned ${status}`, details);
  const message = readSystemOneErrorMessage(body);
  // Validation only admits catalog ids, so a vendor that does not know the model is catalog drift on our side, not
  // something the caller can fix. `record.ts --check` pins this wording.
  if (isUnknownModelRejection(vendor, body)) {
    return new DecisionProviderError('upstream', `${label} does not recognize the model`, details);
  }
  if (vendor === 'subq' && status === 400 && message !== undefined && CONTEXT_OVERFLOW.test(message)) {
    return new DecisionProviderError('context_length', 'The input is over the decision model context window.', details);
  }
  const callerError = status === 400 || status === 422 || (status === 413 && bodyTooLargeIsCallerError);
  // Other 4xx mean a misrouted base URL or a vendor change, not a caller error.
  if (!callerError) return new DecisionProviderError('upstream', `${label} returned ${status}`, details);
  // The vendor's wording describes its own wire format, not our caller's request, so it stays in `raw`.
  return new DecisionProviderError('invalid_request', 'The decision provider rejected the request.', {
    ...details,
    raw: { message, body },
  });
};

/** The wire body for one request; exported so the fixture recorder posts exactly what the adapter would. */
export const toSystemOneRequestBody = (request: DecisionProviderRequest) => {
  const vendor = systemOneVendorOf(request.model);
  const { state, images } = splitInput(request.input, vendor);
  return {
    model: request.model,
    state,
    ...(images.length > 0 ? { images } : {}),
    questions: Object.fromEntries(request.questions.map(question => [question.name, toSystemOneQuestion(question)])),
    ...(SYSTEMONE_VENDOR_PROFILES[vendor].optOutOfStorage ? { store: false } : {}),
  };
};

/** Per-vendor base URLs: a URL overrides the default, `null` leaves that vendor's models unserved. */
export type SystemOneBaseUrls = Partial<Record<SystemOneVendor, string | null>>;

/**
 * `POST /v1/systemone`, spoken by TypeSafe (Jev) and SubQ (Snap). The registry allows one adapter per protocol, so this
 * one routes each request to the vendor the catalog assigns its model.
 */
export class SystemOneDecisionProvider implements DecisionProvider {
  readonly id = 'systemOne' as const;
  readonly models: readonly DecisionModelId[];
  readonly disabledModels: readonly DecisionModelId[];
  private readonly baseUrls: Record<SystemOneVendor, string | null>;

  constructor(baseUrls: SystemOneBaseUrls | string = SYSTEMONE_VENDOR_PROFILES.typesafe.defaultBaseUrl) {
    // The original constructor accepted only a TypeSafe URL. Those callers still use only TypeSafe models.
    const overrides = typeof baseUrls === 'string' ? { typesafe: baseUrls, subq: null } : baseUrls;
    this.baseUrls = {
      typesafe:
        overrides.typesafe === undefined ? SYSTEMONE_VENDOR_PROFILES.typesafe.defaultBaseUrl : overrides.typesafe,
      subq: overrides.subq === undefined ? SYSTEMONE_VENDOR_PROFILES.subq.defaultBaseUrl : overrides.subq,
    };
    this.models = SYSTEMONE_MODELS.filter(model => this.baseUrls[systemOneVendorOf(model)] !== null);
    this.disabledModels = SYSTEMONE_MODELS.filter(model => this.baseUrls[systemOneVendorOf(model)] === null);
  }

  async decide(request: DecisionProviderRequest, ctx: DecisionProviderContext): Promise<ProviderDecision> {
    const vendor = systemOneVendorOf(request.model);
    const { label } = SYSTEMONE_VENDOR_PROFILES[vendor];
    const baseUrl = this.baseUrls[vendor];
    if (baseUrl === null) throw new DecisionProviderError('upstream', `${label} decision models are disabled`);
    const body = toSystemOneRequestBody(request);
    const response = await postJson(`${baseUrl}/v1/systemone`, ctx.apiKey, body, ctx.signal);
    const responseBody = await readJson(response);
    if (!response.ok) {
      const error = toProviderError(vendor, response, responseBody);
      if (error.kind === 'invalid_request' || error.kind === 'upstream' || error.kind === 'context_length') {
        // Server-side only. The vendor message is not logged because it echoes caller question and choice names.
        ctx.logger.warn('systemone_request_rejected', {
          vendor,
          status: response.status,
          errorType: readSystemOneErrorType(responseBody),
          unknownModel: isUnknownModelRejection(vendor, responseBody),
        });
      }
      throw error;
    }

    const parsed = SystemOneResponseSchema.safeParse(responseBody);
    if (!parsed.success) throw upstreamMismatch(label, parsed.error.message);
    const { answers, model, usage } = parsed.data;
    const imageUsage =
      vendor === 'subq' && body.images ? SubqInputTokenDetailsSchema.safeParse(usage.input_tokens_details) : undefined;
    if (imageUsage?.success === false) throw upstreamMismatch(label, imageUsage.error.message);
    const imageInputTokens = imageUsage?.data?.multimodal_tokens?.image;
    return {
      model,
      answers: request.questions.map(question =>
        toRawAnswer(label, question, Object.hasOwn(answers, question.name) ? answers[question.name] : undefined)
      ),
      usage: {
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        ...(imageInputTokens === undefined ? {} : { imageInputTokens }),
      },
    };
  }
}
