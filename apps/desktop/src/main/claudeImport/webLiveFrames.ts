import { z } from 'zod';

/**
 * The part of a `streamed_chat_completion` websocket frame the synced web chats read
 * (`StreamedChatCompletionAction` in b4m-core/common/src/schemas/actions.ts). The server pushes
 * it to every connection of the user, for every notebook, whichever device started the turn.
 * `replies` is cumulative, never a delta, so the latest frame alone is the reply so far.
 */
const LiveQuestFrame = z.object({
  action: z.literal('streamed_chat_completion'),
  quest: z.object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    status: z.string().optional(),
    reply: z.string().nullish(),
    replies: z.array(z.unknown()).nullish(),
  }),
});

export type LiveQuestUpdate = {
  questId: string;
  notebookId: string;
  /** True once the server reports the turn over ('done' or 'stopped'). */
  settled: boolean;
  /** The reply so far; empty while the model has not written anything yet. */
  replyText: string;
};

const SETTLED_STATUSES: ReadonlySet<string> = new Set(['done', 'stopped']);

/** Null for any frame that is not a quest update naming both its quest and its notebook. */
export function readLiveQuestFrame(raw: string): LiveQuestUpdate | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The heartbeat answer is the bare string `pong`, and other frames may not be JSON either.
    return null;
  }
  const frame = LiveQuestFrame.safeParse(parsed);
  if (!frame.success) return null;
  const { quest } = frame.data;
  return {
    questId: quest.id,
    notebookId: quest.sessionId,
    settled: SETTLED_STATUSES.has(quest.status ?? ''),
    replyText: liveReplyText(quest.reply, quest.replies),
  };
}

/** Must agree with `replyOf` in webSessionMapper.ts, or a live reply would jump when the re-read lands. */
function liveReplyText(reply: string | null | undefined, replies: readonly unknown[] | null | undefined): string {
  if (reply?.trim()) return reply.trim();
  const first = (replies ?? []).find((entry): entry is string => typeof entry === 'string' && !!entry.trim());
  return first?.trim() ?? '';
}
