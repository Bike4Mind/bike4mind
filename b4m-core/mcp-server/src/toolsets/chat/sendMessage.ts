import { ApiKeyScope } from '@bike4mind/common';
import { z } from 'zod';
import { WAIT_BUDGET_SECONDS, type ToolContext } from '../../context';
import { isObjectId, objectIdSchema } from '../../ids';
import { chatReplyJob } from '../../jobs/chatReply';
import { budgetSeconds, pollJobs } from '../../jobs/tools';
import { inlineBudgetMs, settleInline, startRefusal } from '../../refusal';
import { envelope, fail } from '../../results';
import type { CallToolResult } from '@modelcontextprotocol/server';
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

interface StartArgs {
  message: string;
  notebook_id?: string;
  model?: string;
  enable_tools: boolean;
}

interface StartedTurn {
  questId: string;
  notebookId: string;
}

type Started = StartedTurn | CallToolResult;

const isStarted = (started: Started): started is StartedTurn => typeof (started as StartedTurn).questId === 'string';

async function startChat({ message, notebook_id, model, enable_tools }: StartArgs, ctx: ToolContext): Promise<Started> {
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
  return { questId: ack.id, notebookId: typeof ack.sessionId === 'string' ? ack.sessionId : (notebook_id ?? '') };
}

interface ClientConfigModels {
  default_id?: string;
  recommended_ids?: string[];
  available?: { id: string; type: string }[];
}

/** The default is used when the caller can reach it as a text model, else the first recommended, else any text model. */
async function pickModel(ctx: ToolContext): Promise<string | CallToolResult> {
  const res = await ctx.transport.call('getClientConfig');
  if (res.status !== 200) return startRefusal(res, ctx, 'send the message');
  const { models } = (res.json ?? {}) as { models?: ClientConfigModels };
  const text = new Set((models?.available ?? []).filter(m => m.type === 'text').map(m => m.id));
  const picked =
    (models?.default_id && text.has(models.default_id) ? models.default_id : undefined) ??
    models?.recommended_ids?.find(id => text.has(id)) ??
    [...text][0];
  return picked ?? fail('No text model is available to this account. Pass a model id from list_public_models.');
}

// Transports whose key bills its own organization. The refused first try still costs a rate-limit hit,
// so later sends skip it for the life of the process.
const orgBilledTransports = new WeakSet<ToolContext['transport']>();

async function startTurn({ message, notebook_id, model, enable_tools }: StartArgs, ctx: ToolContext): Promise<Started> {
  const modelId = model ?? (await pickModel(ctx));
  if (typeof modelId !== 'string') return modelId;
  const body = {
    ...(notebook_id ? { session_id: notebook_id } : { new_session: true }),
    message,
    model: modelId,
    tool_mode: enable_tools ? 'smart' : 'fast',
    skip_auto_offers: true,
  };
  const orgBilled = orgBilledTransports.has(ctx.transport);
  let res = await ctx.transport.call('createSessionTurn', {
    body: orgBilled ? body : { ...body, organization_id: null },
  });
  // An org-billed key refuses a named payer before any turn exists, so one resend cannot duplicate the message.
  if (
    !orgBilled &&
    res.status === 403 &&
    (res.json as { errorCode?: unknown } | undefined)?.errorCode === 'billing_organization_mismatch'
  ) {
    orgBilledTransports.add(ctx.transport);
    res = await ctx.transport.call('createSessionTurn', { body });
  }
  if (res.status !== 200) return startRefusal(res, ctx, 'send the message');
  const ack = (res.json ?? {}) as { quest_id?: unknown; session_id?: unknown };
  if (!isObjectId(ack.quest_id))
    return fail('The message was accepted but its id was not returned. Check the notebook before sending again.');
  return {
    questId: ack.quest_id,
    notebookId: typeof ack.session_id === 'string' ? ack.session_id : (notebook_id ?? ''),
  };
}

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
  // The turns and chat routes and the quest poll and stop routes all accept ai:generate too.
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
    const started =
      ctx.kind === 'stdio'
        ? await startTurn({ message, notebook_id, model, enable_tools }, ctx)
        : await startChat({ message, notebook_id, model, enable_tools }, ctx);
    if (!isStarted(started)) return started;
    const { questId, notebookId } = started;

    const [status] = await pollJobs(
      [{ kind: chatReplyJob, id: questId }],
      inlineBudgetMs(budgetSeconds(wait_seconds, ctx), startedAt),
      ctx
    );
    return settleInline(`chat_reply:${questId}`, status, { notebook_id: notebookId, quest_id: questId });
  },
});
