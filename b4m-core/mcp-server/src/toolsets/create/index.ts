import {
  ApiKeyScope,
  IMAGE_JOB_PROMPT_MAX_CHARS,
  SOUND_EFFECTS_MAX_INPUT_CHARS,
  TTS_ABSOLUTE_MAX_INPUT_CHARS,
} from '@bike4mind/common';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { WAIT_BUDGET_SECONDS, type ToolContext } from '../../context';
import { isObjectId, objectIdSchema } from '../../ids';
import { imageJob } from '../../jobs/imageJob';
import { budgetSeconds, pollJobs } from '../../jobs/tools';
import { inlineBudgetMs, settleInline, startRefusal } from '../../refusal';
import { envelope, fail, ok, resourceLink } from '../../results';
import { defineTool } from '../../tool';
import type { OperationName } from '../../transport/operations';
import type { TransportResponse } from '../../transport/types';
import { apiError, str, strOrNull } from '../http';

const SCOPE = ApiKeyScope.AI_GENERATE;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const editImage = defineTool({
  name: 'edit_image',
  title: 'Edit an image',
  description:
    "Edits an image from the user's Files (file_id from list_files, scanned clean) as the prompt says, and saves the " +
    "result to Files. Spends credits at the model's price; not charged if it fails. Pick a model that takes edits " +
    'from list_public_models. Waits up to wait_seconds, then returns a job for wait_for_job.',
  toolset: 'create',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    file_id: objectIdSchema.describe('The image to edit.'),
    prompt: z.string().trim().min(1).max(IMAGE_JOB_PROMPT_MAX_CHARS).describe('The change to make; sent as written.'),
    model: z.string().min(1).max(200).describe('An image model id that supports edit mode.'),
    mask_file_id: objectIdSchema.optional().describe('A mask image marking where to edit, on models that take one.'),
    size: z.string().min(1).max(32).optional(),
    wait_seconds: z.number().int().min(0).max(WAIT_BUDGET_SECONDS.stdio).default(20),
  },
  outputSchema: envelope(
    z.object({
      image_job_id: z.string(),
      file_id: z.string().nullable().optional(),
      url: z.string().optional().describe('Signed download URL, valid until expires_at.'),
      expires_at: z.string().nullable().optional(),
      content_type: z.string().nullable().optional(),
    })
  ),
  async handler({ file_id, prompt, model, mask_file_id, size, wait_seconds }, ctx) {
    const startedAt = Date.now();
    // The route takes lower-case hex ids only; objectIdSchema accepts either case.
    const inputs = [
      { role: 'edit_source', file_id: file_id.toLowerCase() },
      ...(mask_file_id ? [{ role: 'mask', file_id: mask_file_id.toLowerCase() }] : []),
    ];
    const res = await ctx.transport.call('createImageJob', {
      body: { model, mode: 'edit', prompt, inputs, ...(size ? { size } : {}) },
    });
    if (res.status !== 202 && res.status !== 200) return startRefusal(res, ctx, 'edit the image');
    const id = (res.json as { data?: { id?: unknown }[] } | undefined)?.data?.[0]?.id;
    if (!isObjectId(id)) return fail('The image job started but its id was not returned. Try again shortly.');
    const [status] = await pollJobs(
      [{ kind: imageJob, id }],
      inlineBudgetMs(budgetSeconds(wait_seconds, ctx), startedAt),
      ctx
    );
    const result = status.result as { url?: string; content_type?: string | null } | undefined;
    const links = result?.url ? [resourceLink(result.url, 'edited image', result.content_type ?? undefined)] : [];
    return settleInline(`image_job:${id}`, status, { image_job_id: id }, links);
  },
});

const audioSchema = z.object({
  saved: z.boolean().describe("Whether a copy was kept in the user's Files."),
  file_id: z.string().nullable(),
  url: z.string().nullable().describe('Where to fetch the audio: the saved copy, or a short-lived link.'),
  content_type: z.string(),
  provider: z.string().nullable(),
  save_skipped_reason: z.string().nullable(),
});

// Connect-phase codes on a `fetch failed` TypeError (stdio transport, global fetch): the body was never sent.
const PRE_SEND_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/**
 * Whether a transport throw may have left the route serving (and billing) the request. An abort or timeout may;
 * so may a `fetch failed` whose cause is a dropped socket (ECONNRESET, UND_ERR_SOCKET). Only throws known to
 * precede sending (an invalid URL has no cause; a connect-phase code) are plain failures.
 */
function wasCutOff(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  if (!(error instanceof TypeError) || !error.cause || typeof error.cause !== 'object') return false;
  const code = (error.cause as { code?: unknown }).code;
  return !(typeof code === 'string' && PRE_SEND_CODES.has(code));
}

/**
 * Generated audio (generatedAudioDelivery.ts in apps/client, base64 JSON): the saved copy's URL, the oversized-audio
 * link, or, with neither, the bytes as an MCP audio block so the paid-for result is never dropped.
 */
async function generateAudio(
  ctx: ToolContext,
  operation: Extract<OperationName, 'synthesizeSpeech' | 'generateSoundEffect'>,
  body: Record<string, unknown>,
  what: string
): Promise<CallToolResult> {
  // The route keeps generating (and bills) after a timeout or a dropped request, so neither may read as retryable.
  const doNotRetry = 'Do not call this again for the same text: that generates and bills a second clip.';
  const stillRunning = (detail: string) =>
    fail(
      `${detail} The ${what} may still finish; when it is saved, it appears in the user's Files (list_files). ${doNotRetry}`
    );
  let res: TransportResponse;
  try {
    res = await ctx.transport.call(operation, { body: { ...body, encoding: 'base64' }, signal: ctx.signal });
  } catch (error) {
    if (!wasCutOff(error)) return fail(`Generating the ${what} failed (${errorText(error)}).`);
    return stillRunning(`The request ended before the ${what} came back (${errorText(error)}).`);
  }
  if (res.status === 504) {
    // The route's three 504s (tts.ts / sound-effects.ts in apps/client): a jobId alone is a clip still saving to
    // Files; a jobId with a message is one still billing that Files never gets; neither is a job cancelled before it
    // ran. A 504 without a JSON body is a gateway's, and the route may still be running.
    const timedOut = res.json as { jobId?: unknown; message?: unknown } | undefined;
    const raw = apiError(res, `Generating the ${what} outlasted the request`);
    const error = /[.!?]$/.test(raw) ? raw : `${raw}.`;
    if (timedOut && typeof timedOut.jobId !== 'string')
      return fail(`${error} It was cancelled before it ran and is not billed; a shorter text finishes sooner.`);
    const note = strOrNull(timedOut?.message);
    if (note) return fail(`${error} ${note} ${doNotRetry}`);
    return stillRunning(error);
  }
  if (res.status !== 200) return startRefusal(res, ctx, `generate the ${what}`);
  const out = (res.json ?? {}) as Record<string, unknown>;
  const contentType = str(out.contentType) || 'audio/mpeg';
  const url = strOrNull(out.fileUrl) ?? (out.delivery === 'url' ? strOrNull(out.url) : null);
  const result = ok(
    {
      saved: out.saved === true,
      file_id: strOrNull(out.fabFileId),
      url,
      content_type: contentType,
      provider: strOrNull(out.provider),
      save_skipped_reason: strOrNull(out.saveSkippedReason),
    },
    url ? [resourceLink(url, what, contentType)] : []
  );
  if (!url && typeof out.audio === 'string')
    result.content.push({ type: 'audio', data: out.audio, mimeType: contentType });
  return result;
}

export const textToSpeech = defineTool({
  name: 'text_to_speech',
  title: 'Text to speech',
  description:
    "Reads text aloud and saves the audio to the user's Files. Spends credits by length. provider, model and voice " +
    'default per deployment; a provider without a usable key is swapped for another and provider says which ran.',
  toolset: 'create',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    text: z.string().min(1).max(TTS_ABSOLUTE_MAX_INPUT_CHARS),
    provider: z.string().min(1).max(50).optional().describe('e.g. openai or elevenlabs.'),
    model: z.string().min(1).max(200).optional(),
    voice: z.string().min(1).max(200).optional(),
    language_code: z
      .string()
      .regex(/^[a-z]{2}$/)
      .optional()
      .describe('ISO 639-1, e.g. en; pins the language on models that take it.'),
  },
  outputSchema: envelope(audioSchema),
  handler: ({ text, provider, model, voice, language_code }, ctx) =>
    generateAudio(
      ctx,
      'synthesizeSpeech',
      { text, provider, model, voice, ...(language_code ? { languageCode: language_code } : {}) },
      'speech'
    ),
});

export const generateSoundEffect = defineTool({
  name: 'generate_sound_effect',
  title: 'Generate a sound effect',
  description: "Generates a sound effect from a description and saves it to the user's Files. Spends credits.",
  toolset: 'create',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    text: z.string().min(1).max(SOUND_EFFECTS_MAX_INPUT_CHARS).describe('What it should sound like.'),
    duration_seconds: z.number().min(0.5).max(30).optional(),
    prompt_influence: z.number().min(0).max(1).optional().describe('How literally to follow the text.'),
  },
  outputSchema: envelope(audioSchema),
  handler: ({ text, duration_seconds, prompt_influence }, ctx) =>
    generateAudio(
      ctx,
      'generateSoundEffect',
      { text, durationSeconds: duration_seconds, promptInfluence: prompt_influence },
      'sound effect'
    ),
});

export const createTools = [editImage, textToSpeech, generateSoundEffect];
