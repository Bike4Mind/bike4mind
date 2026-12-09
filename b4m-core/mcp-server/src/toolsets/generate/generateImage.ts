import { ApiKeyScope, IMAGE_JOB_PROMPT_MAX_CHARS } from '@bike4mind/common';
import { z } from 'zod';
import { WAIT_BUDGET_SECONDS } from '../../context';
import { isObjectId } from '../../ids';
import { imageJob } from '../../jobs/imageJob';
import { budgetSeconds, pollJobs } from '../../jobs/tools';
import { inlineBudgetMs, settleInline, startRefusal } from '../../refusal';
import { envelope, fail, resourceLink } from '../../results';
import { defineTool } from '../../tool';

const imageSchema = z.object({
  image_job_id: z.string(),
  file_id: z.string().nullable().optional().describe("The image in the user's Files; null if saving it failed."),
  url: z.string().optional().describe('Signed download URL, valid until expires_at (about 15 minutes).'),
  expires_at: z.string().nullable().optional(),
  content_type: z.string().nullable().optional(),
});

export const generateImage = defineTool({
  name: 'generate_image',
  title: 'Generate an image',
  description:
    "Generates one image from a text prompt and saves it to the user's Files. Spends the user's credits at the " +
    "model's price: reserved up front, not charged if it fails. Pick an image model from list_public_models. " +
    'Waits up to wait_seconds; if the image is not ready by then, returns a job for wait_for_job. stop_job ' +
    'cancels it only before it starts rendering.',
  toolset: 'generate',
  scope: ApiKeyScope.AI_GENERATE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    prompt: z.string().trim().min(1).max(IMAGE_JOB_PROMPT_MAX_CHARS).describe('What to draw; sent as written.'),
    model: z.string().min(1).max(200).describe('An image model id from list_public_models, e.g. gpt-image-1.'),
    size: z.string().min(1).max(32).optional().describe('A size the model accepts, e.g. 1024x1024.'),
    wait_seconds: z.number().int().min(0).max(WAIT_BUDGET_SECONDS.stdio).default(20),
  },
  outputSchema: envelope(imageSchema),
  async handler({ prompt, model, size, wait_seconds }, ctx) {
    const startedAt = Date.now();
    const res = await ctx.transport.call('createImageJob', {
      body: { model, mode: 'generate', prompt, ...(size ? { size } : {}) },
    });
    if (res.status !== 202 && res.status !== 200) return startRefusal(res, ctx, 'generate the image');
    const id = (res.json as { data?: { id?: unknown }[] } | undefined)?.data?.[0]?.id;
    if (!isObjectId(id)) return fail('The image job started but its id was not returned. Try again shortly.');

    const [status] = await pollJobs(
      [{ kind: imageJob, id }],
      inlineBudgetMs(budgetSeconds(wait_seconds, ctx), startedAt),
      ctx
    );
    const result = status.result as { url?: string; content_type?: string | null } | undefined;
    const links = result?.url ? [resourceLink(result.url, 'generated image', result.content_type ?? undefined)] : [];
    return settleInline(`image_job:${id}`, status, { image_job_id: id }, links);
  },
});
