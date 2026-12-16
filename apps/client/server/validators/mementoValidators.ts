import { z } from 'zod';
import { MementoTier, MementoType } from '@bike4mind/common';

export const MementoTypeEnum = z.enum(MementoType);
export const MementoTierEnum = z.enum(MementoTier);

export const CreateMementoSchema = z.object({
  type: MementoTypeEnum,
  tier: MementoTierEnum,
  weight: z.number().min(0).max(1000),
  summary: z.string().min(1),
  // Trimmed before the check: the routes store the trimmed value and the model requires it non-empty.
  fullContent: z.string().trim().min(1, 'fullContent is required'),
  sessionId: z.string().min(1, 'Session ID is required'),
  questId: z.string().optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  lastAccessedAt: z.preprocess(val => (val ? new Date(val as string) : new Date()), z.date()).optional(),
  isArchived: z.boolean().optional(),
});

export const UpdateMementoSchema = CreateMementoSchema.partial()
  .omit({
    type: true, // type cannot be changed per business rules (optional, remove if allowed)
  })
  .extend({ fullContent: z.string().optional() });

export type CreateMementoInput = z.infer<typeof CreateMementoSchema>;
export type UpdateMementoInput = z.infer<typeof UpdateMementoSchema>;
