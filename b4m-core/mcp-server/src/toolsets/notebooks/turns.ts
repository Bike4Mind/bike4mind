import { z } from 'zod';

export const DEFAULT_REPLY_CHARS = 2000;
export const MAX_REPLY_CHARS = 20000;

export const turnSchema = z.object({
  id: z.string(),
  untrusted_prompt: z.string().nullable(),
  prompt_truncated: z.boolean(),
  prompt_chars: z.number().describe('Length of the full prompt.'),
  untrusted_reply: z.string().nullable(),
  reply_truncated: z.boolean(),
  reply_chars: z.number().describe('Length of the full reply.'),
  status: z.string().nullable(),
  type: z.string().nullable(),
  created_at: z.string(),
  credits_used: z.number().nullable(),
});
export type Turn = z.infer<typeof turnSchema>;

export interface UpstreamQuest {
  id?: unknown;
  prompt?: unknown;
  reply?: unknown;
  status?: unknown;
  type?: unknown;
  createdAt?: unknown;
  creditsUsed?: unknown;
}

const strOrNull = (v: unknown) => (typeof v === 'string' ? v : null);

/** One listed quest as a turn, its prompt and reply each cut to `maxChars`. */
export function toTurn(q: UpstreamQuest, maxChars: number): Turn {
  const prompt = strOrNull(q.prompt);
  const reply = strOrNull(q.reply);
  return {
    id: String(q.id ?? ''),
    untrusted_prompt: prompt === null ? null : prompt.slice(0, maxChars),
    prompt_truncated: prompt !== null && prompt.length > maxChars,
    prompt_chars: prompt?.length ?? 0,
    untrusted_reply: reply === null ? null : reply.slice(0, maxChars),
    reply_truncated: reply !== null && reply.length > maxChars,
    reply_chars: reply?.length ?? 0,
    status: strOrNull(q.status),
    type: strOrNull(q.type),
    created_at: String(q.createdAt ?? ''),
    credits_used: typeof q.creditsUsed === 'number' ? q.creditsUsed : null,
  };
}

export const NOTEBOOK_NOT_FOUND = 'No notebook with that id is visible to this key. Call search_notebooks for ids.';
export const NOTEBOOKS_FORBIDDEN = 'Reading notebooks was refused: the key needs notebooks:read.';
