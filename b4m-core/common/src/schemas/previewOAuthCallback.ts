import { z } from 'zod';
import { oauthRedirectUriSchema } from './oauthClient';

export const PreviewOAuthPrNumberSchema = z.string().regex(/^[1-9][0-9]{0,11}$/);
export const PreviewOAuthCallbackClientIdSchema = z
  .string()
  .max(53)
  .regex(/^b4m_[a-z0-9]+(?:_[a-z0-9]+)*_[0-9a-f]{8}$/);
export const PreviewOAuthCallbackParamsSchema = z.object({ prNumber: PreviewOAuthPrNumberSchema }).strict();
export const PreviewOAuthCallbackQuerySchema = z.object({}).strict();
export const PreviewOAuthCallbackBodySchema = z.object({}).strict().optional();

const callbackUriSchema = z
  .string()
  .max(2048)
  .refine(value => {
    if (!oauthRedirectUriSchema.safeParse(value).success) return false;
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.search && !url.hash && url.href === value;
  });

const observationFields = {
  clientId: PreviewOAuthCallbackClientIdSchema,
  prNumber: PreviewOAuthPrNumberSchema,
  callbackUri: callbackUriSchema,
  present: z.boolean(),
  requestId: z.string().min(1).max(128),
  observedAt: z.string().datetime(),
};

export const PreviewOAuthCallbackResponseSchema = z
  .object({ ...observationFields, changed: z.literal(false) })
  .strict();
export const PreviewOAuthCallbackMutationResponseSchema = z
  .object({ ...observationFields, changed: z.boolean(), auditId: z.string().min(1).max(128) })
  .strict();

export type PreviewOAuthCallbackResponse = z.infer<typeof PreviewOAuthCallbackResponseSchema>;
export type PreviewOAuthCallbackMutationResponse = z.infer<typeof PreviewOAuthCallbackMutationResponseSchema>;
