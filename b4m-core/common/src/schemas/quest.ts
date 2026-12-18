import { z } from 'zod';
import { ChatQuestPollResultSchema } from './chat';
import { TurnTimingPollSchema } from './turnTiming';

export const QuestIdParamSchema = z.object({
  id: z.string().min(1).describe('The quest id returned by POST /api/chat or another async start.'),
});

export const GeneratedFileSchema = z.object({
  name: z.string(),
  url: z.string().describe('Presigned download URL. Short-lived (about an hour): fetch it promptly, do not store it.'),
  isImage: z.boolean(),
  isAudio: z.boolean(),
  isVideo: z.boolean(),
});

export type GeneratedFile = z.infer<typeof GeneratedFileSchema>;

/** Response of POST /api/v1/quests/{id}/stop. */
export const StopQuestResponseSchema = z.object({
  id: z.string(),
  status: z
    .enum(['pending', 'running', 'done', 'stopped'])
    .describe('`stopped` once stopped; a quest that had already finished keeps its terminal status.'),
});

/**
 * Response of GET /api/v1/quests/{id}. Extends the outcome subset the async chat and image
 * ACKs already publish (ChatQuestPollResultSchema) with the rest of what the handler returns.
 * `pending` is written before a quest starts running and is non-terminal, like `running`.
 */
export const QuestPollResponseSchema = ChatQuestPollResultSchema.extend({
  status: z.enum(['pending', 'running', 'done', 'stopped']).optional(),
  sessionId: z.string(),
  images: z.array(z.string()),
  // Rendered-video basenames; resolved into `files` alongside `images`.
  videos: z.array(z.string()),
  files: z.array(GeneratedFileSchema),
  // Loose: tool payloads are a heterogeneous union with no shared Zod shape.
  toolPayloads: z.array(z.unknown()),
  createdAt: z.coerce.date().optional(),
  updatedAt: z.coerce.date().optional(),
  // Loose: PromptMetaZodSchema unions in a z.map, which OpenAPI cannot represent. Redacted for sharees.
  promptMeta: z.record(z.string(), z.unknown()).optional(),
  attachmentNotices: z.array(z.string()).optional(),
  // Loose: mirrors IAttachmentDelivery (requested, delivered, fullyDelivered, dropped, droppedIds).
  attachmentDelivery: z.record(z.string(), z.unknown()).optional(),
  turnTiming: TurnTimingPollSchema.optional(),
  executionTracking: z.unknown().optional(),
});

export type QuestPollResponse = z.infer<typeof QuestPollResponseSchema>;
