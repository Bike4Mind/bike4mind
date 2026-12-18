import { z } from 'zod';
import type { ApiErrorCode } from '../apiErrorCodes';
import { ApiErrorSchema } from './chat';

export const MEDIUM_DESCRIPTION_TARGETS = ['image', 'video', 'music'] as const;
export const MEDIUM_DESCRIPTION_ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4'] as const;
export const MAX_MEDIUM_SOURCE_PROMPT_CHARS = 2_000;

export const MediumDescriptionTargetSchema = z.enum(MEDIUM_DESCRIPTION_TARGETS);

export const MediumDescriptionRequestSchema = z.object({
  file_id: z.string().min(1),
  target: MediumDescriptionTargetSchema,
  source_prompt: z.string().max(MAX_MEDIUM_SOURCE_PROMPT_CHARS).optional(),
});

export type MediumDescriptionRequest = z.infer<typeof MediumDescriptionRequestSchema>;
export type MediumDescriptionTarget = z.infer<typeof MediumDescriptionTargetSchema>;

/** Suggested generation params. Only the ones that apply to the requested `target` are returned. */
export const MediumDescriptionParamsSchema = z.object({
  mood: z.string().optional(),
  tempo_bpm: z.number().int().positive().optional(),
  duration_seconds: z.number().positive().optional(),
  aspect_ratio: z.enum(MEDIUM_DESCRIPTION_ASPECT_RATIOS).optional(),
});

export type MediumDescriptionParams = z.infer<typeof MediumDescriptionParamsSchema>;

export const MediumDescriptionResponseSchema = z.object({
  prompt: z.string(),
  params: MediumDescriptionParamsSchema,
});

export type MediumDescriptionResponse = z.infer<typeof MediumDescriptionResponseSchema>;

export const MEDIUM_DESCRIPTION_ERROR_CODES = [
  'provider_not_configured',
  'provider_rejected',
] as const satisfies readonly ApiErrorCode[];

export const MediumDescriptionErrorSchema = ApiErrorSchema.extend({
  errorCode: z.enum(MEDIUM_DESCRIPTION_ERROR_CODES).optional(),
});
