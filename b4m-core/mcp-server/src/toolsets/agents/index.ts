import { ApiKeyScope } from '@bike4mind/common';
import { z } from 'zod';
import { WAIT_BUDGET_SECONDS } from '../../context';
import { isObjectId, objectIdSchema } from '../../ids';
import { agentRunJob } from '../../jobs/agentRun';
import { budgetSeconds, pollJobs } from '../../jobs/tools';
import { inlineBudgetMs, settleInline, startRefusal } from '../../refusal';
import { CURSOR_HINT, envelope, fail, needsConfirmation, ok, paginationInput, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import type { TransportResponse } from '../../transport/types';
import { httpFailure, isScopeRefusal, nextCursor, str, strings, strOrNull } from '../http';

const agentSchema = z.object({
  id: z.string(),
  untrusted_name: z.string(),
  untrusted_description: z.string(),
  allowed_tools: z.array(z.string()).nullable().describe('Tools the agent may call; null means the default set.'),
  preferred_model: z.string().nullable(),
  is_owner: z.boolean().describe('False for an agent shared with you.'),
});

// AgentResourceSchema in @bike4mind/common (schemas/agentPublic.ts).
const toAgent = (a: Record<string, unknown>): z.infer<typeof agentSchema> => ({
  id: str(a.id),
  untrusted_name: str(a.name),
  untrusted_description: str(a.description),
  allowed_tools: Array.isArray(a.allowed_tools) ? strings(a.allowed_tools) : null,
  preferred_model: strOrNull(a.preferred_model),
  is_owner: a.is_owner === true,
});

export const listAgents = defineTool({
  name: 'list_agents',
  title: 'List agents',
  description: `Lists the agents you own and the ones shared with you. Run one with run_agent. Paginated. ${UNTRUSTED_NOTE}`,
  toolset: 'agents',
  scope: ApiKeyScope.READ_AGENTS,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { ...paginationInput },
  outputSchema: envelope(z.object({ agents: z.array(agentSchema), next_cursor: z.string().nullable() })),
  async handler({ limit, cursor }, ctx) {
    const res = await ctx.transport.call('listAgents', { query: { limit, cursor } });
    if (res.status === 422) return fail(CURSOR_HINT);
    if (res.status !== 200) return fail(httpFailure(res, 'Listing agents', ApiKeyScope.READ_AGENTS));
    const body = (res.json ?? {}) as { data?: Record<string, unknown>[]; next_cursor?: unknown };
    return ok({ agents: (body.data ?? []).map(toAgent), next_cursor: nextCursor(body) });
  },
});

const NOTEBOOK_REFUSED =
  'Starting a notebook for the run was refused: the key needs notebooks:write (or ai:generate). Pass the ' +
  'notebook_id of a notebook you own instead.';

export const runAgent = defineTool({
  name: 'run_agent',
  title: 'Run an agent',
  description:
    'Runs a tool-using agent on your message in a notebook you own (a new one if notebook_id is omitted). Spends ' +
    'credits. Web search, web fetch, deep research and blog tools are denied unless named in allowed_tools: then ' +
    'it returns needs_confirmation and starts only once the owner approves at confirm_url. A run that calls a ' +
    'denied tool fails, naming it. No tool answers the permission prompts of a run. Waits up to wait_seconds, then ' +
    `returns an agent_run job; stop_job stops it. ${UNTRUSTED_NOTE}`,
  toolset: 'agents',
  scope: ApiKeyScope.AI_CHAT,
  alsoScopes: [ApiKeyScope.AI_GENERATE],
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    message: z.string().trim().min(1).max(100_000).describe('What the agent should do.'),
    agent_id: objectIdSchema.optional().describe('An agent from list_agents; omit for the default agent.'),
    notebook_id: objectIdSchema.optional().describe('A notebook you own; omit to start a new one.'),
    model: z.string().min(1).max(200).optional().describe('A model id from list_models; omit for the default.'),
    allowed_tools: z
      .array(z.string().min(1).max(100))
      .max(50)
      .optional()
      .describe('Tools to give the run, approved for it. Outbound ones (web_search, web_fetch, ...) need the owner.'),
    max_iterations: z.number().int().min(1).max(100).optional(),
    wait_seconds: z.number().int().min(0).max(WAIT_BUDGET_SECONDS.stdio).default(20),
  },
  outputSchema: envelope(
    z.object({
      execution_id: z.string().optional(),
      notebook_id: z.string().nullable().optional(),
      untrusted_answer: z.string().optional(),
      detail: z.unknown().optional(),
      web_url: z.string().optional().describe('Set while the run waits for the user in the app.'),
      note: z.string().optional(),
    })
  ),
  async handler({ message, agent_id, notebook_id, model, allowed_tools, max_iterations, wait_seconds }, ctx) {
    const startedAt = Date.now();
    let sessionId = notebook_id;
    if (!sessionId) {
      const created = await ctx.transport.call('createSession', { body: { name: 'Agent run' } });
      if (isScopeRefusal(created)) return fail(NOTEBOOK_REFUSED);
      if (created.status !== 200 && created.status !== 201) {
        return fail(httpFailure(created, 'Starting a notebook for the run', ApiKeyScope.WRITE_NOTEBOOKS));
      }
      const s = (created.json ?? {}) as Record<string, unknown>;
      sessionId = str(s.id) || str(s._id);
      if (!isObjectId(sessionId)) {
        return fail(
          'The server did not return an ID for the new notebook. Check your notebooks before starting another run.'
        );
      }
    }
    const createdNotebook = notebook_id ? null : sessionId;
    const withCreatedNotebook = (result: ReturnType<typeof fail>): ReturnType<typeof fail> => {
      const [first] = result.content;
      if (!createdNotebook || !result.isError || first?.type !== 'text') return result;
      return fail(
        `${first.text} The notebook ${createdNotebook} was created for this run: use it as notebook_id for any follow-up.`
      );
    };

    const startUnconfirmed = (message: string) =>
      fail(`${message} Check notebook ${sessionId} in the app before starting another run.`);

    let res: TransportResponse;
    try {
      res = await ctx.transport.call('startAgentExecution', {
        body: {
          session_id: sessionId,
          message,
          ...(agent_id ? { agent_id } : {}),
          ...(model ? { model } : {}),
          ...(allowed_tools?.length ? { tools: allowed_tools } : {}),
          ...(max_iterations ? { max_iterations } : {}),
        },
      });
    } catch {
      return startUnconfirmed(
        'The connection ended before the start response arrived. The agent run may have started.'
      );
    }

    const body = (res.json ?? {}) as {
      status?: unknown;
      id?: unknown;
      confirmation_id?: unknown;
      confirm_url?: unknown;
      dispatch_unconfirmed?: unknown;
      execution_id?: unknown;
    };
    if (res.status === 202 && body.status === 'needs_confirmation') {
      if (typeof body.confirmation_id !== 'string' || typeof body.confirm_url !== 'string') {
        return startUnconfirmed('The server asked for approval but did not return the confirmation details.');
      }
      return needsConfirmation(`confirmation:${body.confirmation_id}`, body.confirm_url, { notebook_id: sessionId });
    }
    if (res.status === 404) {
      return withCreatedNotebook(fail('No notebook or organization with that id that you own. Check notebook_id.'));
    }
    if (res.status === 409) {
      return withCreatedNotebook(
        fail('Too many agent runs are in flight. Wait for one (wait_for_job) or stop one (stop_job), then retry.')
      );
    }
    if (res.status === 502 && body.dispatch_unconfirmed === true && isObjectId(body.execution_id)) {
      return fail(
        `The agent run may have started in notebook ${sessionId}. Check agent_run:${body.execution_id} with ` +
          'wait_for_job before starting another run.'
      );
    }
    if (res.status !== 202) {
      if (res.status >= 400 && res.status < 500 && res.status !== 408) {
        return withCreatedNotebook(startRefusal(res, ctx, 'run the agent'));
      }
      return startUnconfirmed('The start response did not confirm whether the agent run began.');
    }
    if (!isObjectId(body.id)) {
      return startUnconfirmed('The server accepted the agent run but did not return its execution ID.');
    }
    const id = body.id;

    const [status] = await pollJobs(
      [{ kind: agentRunJob, id }],
      inlineBudgetMs(budgetSeconds(wait_seconds, ctx), startedAt),
      ctx
    );
    const waiting = (status.state === 'pending' && status.result) || {};
    return withCreatedNotebook(
      settleInline(`agent_run:${id}`, status, { execution_id: id, notebook_id: sessionId, ...waiting })
    );
  },
});

export const agentTools = [listAgents, runAgent];
