import { z } from 'zod';

/**
 * One-click AI actions on a production (POST /api/studio/compositions/:id/actions): each runs one production tool
 * (production_generate_shot or production_add_audio) for a single shot or audio part, without a chat turn.
 */
export const PRODUCTION_ACTION_KINDS = [
  'regenerate_shot',
  'animate_shot',
  'regenerate_voiceover',
  'change_music',
  'add_sound_effects',
] as const;
export type ProductionActionKind = (typeof PRODUCTION_ACTION_KINDS)[number];

/** New key-frame takes one Regenerate makes for a shot. */
export const PRODUCTION_ACTION_TAKES = 2;
/** production_add_audio takes at most this many sound effects in one call. */
export const PRODUCTION_ACTION_SFX_MAX = 12;
/** production_add_audio caps each sound effect at this many seconds. */
export const PRODUCTION_ACTION_SFX_MAX_SECONDS = 5;

const ShotIdSchema = z.string().min(1).max(64);

export const ProductionActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('regenerate_shot'), shotId: ShotIdSchema }),
  z.object({ kind: z.literal('animate_shot'), shotId: ShotIdSchema }),
  z.object({ kind: z.literal('regenerate_voiceover') }),
  z.object({ kind: z.literal('change_music') }),
  z.object({ kind: z.literal('add_sound_effects') }),
]);
export type ProductionAction = z.infer<typeof ProductionActionSchema>;

export const ProductionActionRequestSchema = z.object({
  action: ProductionActionSchema,
  // Chosen by the client per click and sent again on each follow-up call, so the follow-ups attach to the jobs the
  // first call started instead of paying for new ones.
  runId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/, 'Not a valid run id'),
  // A follow-up call for a run still pending; it never redoes the first call's setup (e.g. dropping the old clip).
  resume: z.boolean().optional(),
});
export type ProductionActionRequest = z.infer<typeof ProductionActionRequestSchema>;

export const ProductionActionResponseSchema = z.object({
  // pending: jobs are still running; call again with the same runId and resume: true.
  status: z.enum(['done', 'pending']),
  // A partial result worth showing, e.g. one sound effect of several failed.
  message: z.string().optional(),
});
export type ProductionActionResponse = z.infer<typeof ProductionActionResponseSchema>;
