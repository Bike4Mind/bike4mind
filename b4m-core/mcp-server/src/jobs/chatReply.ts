import { objectIdSchema } from '../ids';
import { billingRefusal } from '../refusal';
import { isTransientStatus, readJobTimestamps, type JobKind, type JobStatus } from './types';

interface UpstreamQuest {
  id?: unknown;
  status?: unknown;
  type?: unknown;
  errorCode?: unknown;
  reply?: unknown;
  sessionId?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  fallbackInfo?: { fallbackModel?: unknown } | null;
}

const str = (value: unknown) => (typeof value === 'string' && value ? value : null);

/**
 * Maps a quest from GET /api/v1/quests/{id} (quest.contract.ts in @bike4mind/common). A `done` quest of
 * `type: "error"` and a `stopped` one are failures; their `reply` explains why, or for a credit or spend-freeze code,
 * the same fix a refused start gets.
 */
export function chatReplyStatus(body: unknown, baseUrl: string): JobStatus {
  const quest = (body ?? {}) as UpstreamQuest;
  const reply = str(quest.reply);
  if (quest.status === 'stopped') return { state: 'failed', error: reply ?? 'The reply was stopped.' };
  if (quest.status !== 'done') return { state: 'pending' };
  if (quest.type === 'error') {
    const code = str(quest.errorCode);
    const billing = billingRefusal(code, baseUrl, 'finish the reply');
    if (billing) return { state: 'failed', error: billing };
    const message = reply ?? 'The reply failed.';
    return { state: 'failed', error: code ? `${message} (${code})` : message };
  }
  const fallbackModel = str(quest.fallbackInfo?.fallbackModel);
  return {
    state: 'done',
    result: {
      notebook_id: String(quest.sessionId ?? ''),
      quest_id: String(quest.id ?? ''),
      reply: reply ?? '',
      ...(fallbackModel ? { answered_by_fallback_model: fallbackModel } : {}),
    },
  };
}

export const chatReplyJob: JobKind = {
  kind: 'chat_reply',
  idSchema: objectIdSchema,

  async poll(id, ctx, signal) {
    const res = await ctx.transport.call('getQuest', { params: { id }, signal });
    if (res.status === 404)
      return { state: 'failed', error: 'Chat reply not found; its notebook may be deleted.', missing: true };
    if (isTransientStatus(res.status)) throw new Error(`chat reply lookup returned HTTP ${res.status}`);
    if (res.status < 200 || res.status >= 300)
      return { state: 'failed', error: `Chat reply lookup was refused with HTTP ${res.status}.` };
    const quest = (res.json ?? {}) as UpstreamQuest;
    return {
      ...chatReplyStatus(quest, ctx.baseUrl),
      ...(quest.status === 'stopped' ? { taskState: 'cancelled' as const } : {}),
      ...readJobTimestamps(quest.createdAt, quest.updatedAt),
    };
  },

  async stop(id, ctx, signal) {
    // The stop route answers `stopped` for a turn stopped earlier too, so a finished turn is told apart first. The
    // pre-read only refines the answer: if it throws (other than on abort), the stop is still attempted.
    const current = await ctx.transport.call('getQuest', { params: { id }, signal }).catch(error => {
      if (signal.aborted) throw error;
      return undefined;
    });
    if (current?.status === 404) return false;
    const before = (current?.json as UpstreamQuest | undefined)?.status;
    if (current && current.status >= 200 && current.status < 300 && (before === 'stopped' || before === 'done'))
      return false;
    const res = await ctx.transport.call('stopQuest', { params: { id }, signal });
    if (res.status === 404) return false;
    if (res.status < 200 || res.status >= 300) throw new Error(`stopping the chat reply returned HTTP ${res.status}`);
    // A quest that had already finished comes back with its own terminal status.
    const body = res.json as { status?: unknown } | undefined;
    return body?.status === 'stopped';
  },
};
