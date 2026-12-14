import { ApiKeyScope } from '@bike4mind/common';
import { z } from 'zod';
import { WAIT_BUDGET_SECONDS } from '../../context';
import { isObjectId, objectIdSchema } from '../../ids';
import { chatReplyJob } from '../../jobs/chatReply';
import { budgetSeconds, pollJobs } from '../../jobs/tools';
import { inlineBudgetMs, settleInline, startRefusal } from '../../refusal';
import { envelope, fail } from '../../results';
import { defineTool } from '../../tool';

const replySchema = z.object({
  notebook_id: z.string().describe('Pass it back as notebook_id to continue this conversation.'),
  quest_id: z.string(),
  reply: z.string().optional(),
  answered_by_fallback_model: z
    .string()
    .optional()
    .describe('Set when the requested model failed and this one answered.'),
});

export const sendMessage = defineTool({
  name: 'send_message',
  title: 'Send a chat message',
  description:
    "Sends a message to a Bike4Mind AI model and returns its reply. Spends the user's credits. Without notebook_id " +
    'it starts a new notebook; pass the returned notebook_id to continue it (only notebooks the user owns). ' +
    'enable_tools lets the model use its built-in tools; web and research tools are off here. Waits up to ' +
    'wait_seconds; a reply not ready by then comes back as a job for wait_for_job, and stop_job stops it.',
  toolset: 'chat',
  scope: ApiKeyScope.AI_CHAT,
  // The chat route and the quest poll and stop routes all accept ai:generate too.
  stdioAlternateScopes: [ApiKeyScope.AI_GENERATE],
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    message: z.string().trim().min(1).max(100_000),
    notebook_id: objectIdSchema.optional().describe('A notebook_id from an earlier reply; omit to start a new one.'),
    model: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('A text model id from list_public_models; omit for the default.'),
    enable_tools: z.boolean().default(false),
    wait_seconds: z.number().int().min(0).max(WAIT_BUDGET_SECONDS.stdio).default(20),
  },
  outputSchema: envelope(replySchema),
  stdioLegacyArgs: {
    inputSchema: {
      notebookId: objectIdSchema.optional().describe('Deprecated: use notebook_id.'),
      systemPrompt: z.string().optional().describe('No longer supported; leave it out.'),
    },
    mapArgs: ({ notebookId, systemPrompt, ...args }) => {
      if (systemPrompt !== undefined) throw new Error('systemPrompt is no longer supported: leave it out.');
      if (notebookId !== undefined && args.notebook_id !== undefined && notebookId !== args.notebook_id) {
        throw new Error('notebookId and notebook_id differ: pass notebook_id only.');
      }
      return { ...args, notebook_id: args.notebook_id ?? notebookId };
    },
  },
  async handler({ message, notebook_id, model, enable_tools, wait_seconds }, ctx) {
    const startedAt = Date.now();
    const res = await ctx.transport.call('sendChatMessage', {
      body: {
        message,
        // A JWT caller (stdio stored login) would otherwise land in its last-opened notebook.
        ...(notebook_id ? { sessionId: notebook_id } : { newConversation: true }),
        ...(model ? { model } : {}),
        wait: false,
        toolMode: enable_tools ? 'smart' : 'fast',
        skip_auto_offers: true,
      },
    });
    if (res.status !== 200 && res.status !== 202) return startRefusal(res, ctx, 'send the message');
    const ack = (res.json ?? {}) as { id?: unknown; sessionId?: unknown };
    if (!isObjectId(ack.id)) return fail('The message was accepted but its id was not returned. Try again shortly.');
    const notebookId = typeof ack.sessionId === 'string' ? ack.sessionId : (notebook_id ?? '');

    const [status] = await pollJobs(
      [{ kind: chatReplyJob, id: ack.id }],
      inlineBudgetMs(budgetSeconds(wait_seconds, ctx), startedAt),
      ctx
    );
    return settleInline(`chat_reply:${ack.id}`, status, { notebook_id: notebookId, quest_id: ack.id });
  },
});
