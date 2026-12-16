import { describe, expect, it } from 'vitest';
import { AGENT_RUN_STEP_MAX_CHARS, AGENT_RUN_STEPS_KEPT, agentRunJob, agentRunStatus } from '../../jobs/agentRun';
import { confirmationJob } from '../../jobs/confirmation';
import { parseJob } from '../../jobs/registry';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';
import { DEFAULT_TOOLSETS, OPT_IN_TOOLSETS, parseToolsets } from '../../toolsets';
import type { OperationName } from '../../transport/operations';
import type { TransportResponse } from '../../transport/types';

const AGENT = '64b7f0c2a1b2c3d4e5f60718';
const RUN = '74b7f0c2a1b2c3d4e5f60719';
const NOTEBOOK = '84b7f0c2a1b2c3d4e5f6071a';
const CONFIRMATION = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const BASE = 'https://app.example.com';

const routed = (routes: Partial<Record<OperationName, () => TransportResponse>>) =>
  mockTransport(async op => routes[op]?.() ?? json(500, {}));
const call = async (transport: ReturnType<typeof mockTransport>, name: string, args: Record<string, unknown>) =>
  (await connectClient(makeCtx({ transport }))).callTool({ name, arguments: args });
const accepted = () => json(202, { id: RUN, status: 'pending', session_id: NOTEBOOK });
const run = (over: Record<string, unknown>) => ({ id: RUN, session_id: NOTEBOOK, steps: [], ...over });

describe('agents toolset', () => {
  it('is opt-in', () => {
    expect(OPT_IN_TOOLSETS).toContain('agents');
    expect(DEFAULT_TOOLSETS).not.toContain('agents');
  });

  it('lists list_agents with agents:read and run_agent with ai:chat or ai:generate', async () => {
    const names = async (scopes: string[]) =>
      (await (await connectClient(makeCtx({ scopes, toolsets: parseToolsets('agents') }))).listTools()).tools.map(
        t => t.name
      );
    expect(await names(['agents:read'])).toContain('list_agents');
    expect(await names(['agents:read'])).not.toContain('run_agent');
    expect(await names(['ai:chat'])).toContain('run_agent');
    expect(await names(['ai:generate'])).toContain('run_agent');
    expect(await names(['ai:chat'])).not.toContain('list_agents');
  });

  it('list_agents passes the page and marks names and descriptions untrusted', async () => {
    const transport = routed({
      listAgents: () =>
        json(200, {
          data: [
            { id: AGENT, name: 'Scout', description: 'd', allowed_tools: null, preferred_model: null, is_owner: true },
          ],
          next_cursor: 'c2',
        }),
    });
    const res = await call(transport, 'list_agents', { limit: 5, cursor: 'c1' });
    expect(transport.call).toHaveBeenCalledWith('listAgents', { query: { limit: 5, cursor: 'c1' } });
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: {
        agents: [
          {
            id: AGENT,
            untrusted_name: 'Scout',
            untrusted_description: 'd',
            allowed_tools: null,
            preferred_model: null,
            is_owner: true,
          },
        ],
        next_cursor: 'c2',
      },
    });
  });

  it('list_agents names the scope it is refused for', async () => {
    const transport = routed({ listAgents: () => json(403, { error: 'no', required_scopes: ['agents:read'] }) });
    expect(resultText(await call(transport, 'list_agents', {}))).toMatch(/needs agents:read/);
  });

  it('run_agent starts the run in the given notebook and settles inline', async () => {
    const transport = routed({
      startAgentExecution: accepted,
      getAgentExecution: () => json(200, run({ status: 'completed', answer: 'done', total_iterations: 2 })),
    });
    const res = await call(transport, 'run_agent', {
      message: 'go',
      notebook_id: NOTEBOOK,
      agent_id: AGENT,
      allowed_tools: ['math_evaluate'],
      max_iterations: 4,
    });
    expect(transport.call).toHaveBeenCalledWith('startAgentExecution', {
      body: { session_id: NOTEBOOK, message: 'go', agent_id: AGENT, tools: ['math_evaluate'], max_iterations: 4 },
    });
    expect(transport.call).not.toHaveBeenCalledWith('createSession', expect.anything());
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { execution_id: RUN, notebook_id: NOTEBOOK, untrusted_answer: 'done' },
    });
  });

  it('run_agent creates a notebook when none is given, and says which scope a refusal needs', async () => {
    const transport = routed({
      createSession: () => json(200, { id: NOTEBOOK, name: 'Agent run' }),
      startAgentExecution: accepted,
      getAgentExecution: () => json(200, run({ status: 'running' })),
    });
    const res = await call(transport, 'run_agent', { message: 'go', wait_seconds: 0 });
    expect(transport.call).toHaveBeenCalledWith('createSession', { body: { name: 'Agent run' } });
    expect(res.structuredContent).toMatchObject({
      status: 'pending',
      job: `agent_run:${RUN}`,
      result: { execution_id: RUN, notebook_id: NOTEBOOK },
    });
    expect(parseJob(`agent_run:${RUN}`)).toEqual({ kind: agentRunJob, id: RUN });

    const refused = routed({ createSession: () => json(403, { error: 'no', required_scopes: ['notebooks:write'] }) });
    expect(resultText(await call(refused, 'run_agent', { message: 'go' }))).toMatch(/notebooks:write.*notebook_id/);
    expect(refused.call).not.toHaveBeenCalledWith('startAgentExecution', expect.anything());
  });

  it('run_agent passes on a notebook refusal that is not about scopes', async () => {
    const refused = routed({ createSession: () => json(403, { error: 'Account suspended' }) });
    const text = resultText(await call(refused, 'run_agent', { message: 'go' }));
    expect(text).toMatch(/Account suspended/);
    expect(text).not.toMatch(/notebooks:write/);
  });

  it.each<[string, Partial<Record<OperationName, () => TransportResponse>>, RegExp]>([
    ['a 404', { startAgentExecution: () => json(404, { error: 'nope' }) }, /Check notebook_id/],
    ['the in-flight cap', { startAgentExecution: () => json(409, { error: 'too many' }) }, /stop one \(stop_job\)/],
    ['another refusal', { startAgentExecution: () => json(403, { error: 'Org says no' }) }, /Org says no/],
    [
      'a failed run',
      { startAgentExecution: accepted, getAgentExecution: () => json(200, run({ status: 'failed', error: 'boom' })) },
      /boom/,
    ],
  ])('run_agent identifies the new notebook after %s', async (_, routes, why) => {
    const transport = routed({ createSession: () => json(200, { id: NOTEBOOK, name: 'Agent run' }), ...routes });
    const text = resultText(await call(transport, 'run_agent', { message: 'go' }));
    expect(text).toMatch(why);
    expect(text).toContain(`The notebook ${NOTEBOOK} was created for this run`);
  });

  it.each<[string, () => TransportResponse, RegExp]>([
    [
      'a confirmation with no details',
      () => json(202, { status: 'needs_confirmation' }),
      /did not return the confirmation details/,
    ],
    ['a start with no execution ID', () => json(202, { status: 'pending' }), /did not return its execution ID/],
    ['an unavailable upstream', () => json(502, {}), /did not confirm whether the agent run began/],
    [
      'a network throw',
      () => {
        throw new Error('socket hang up');
      },
      /The agent run may have started/,
    ],
  ])('run_agent directs the caller to the notebook after %s', async (_, startAgentExecution, why) => {
    for (const notebook_id of [undefined, NOTEBOOK]) {
      const transport = routed({ createSession: () => json(200, { id: NOTEBOOK }), startAgentExecution });
      const result = await call(transport, 'run_agent', { message: 'go', notebook_id });
      expect(result.isError).toBe(true);
      const text = resultText(result);
      expect(text).toMatch(why);
      expect(text).toContain(`Check notebook ${NOTEBOOK} in the app before starting another run.`);
      expect(text).not.toMatch(/try again|retry/i);
      expect(transport.call.mock.calls.filter(([op]) => op === 'startAgentExecution')).toHaveLength(1);
    }
  });

  it('run_agent gives callers the pollable execution ID when dispatch is unconfirmed', async () => {
    const transport = routed({
      startAgentExecution: () => json(502, { dispatch_unconfirmed: true, execution_id: RUN }),
    });
    const res = await call(transport, 'run_agent', { message: 'go', notebook_id: NOTEBOOK });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toContain(`Check agent_run:${RUN} with wait_for_job`);
    expect(transport.call).toHaveBeenCalledTimes(1);
  });

  it('run_agent names no notebook it did not create', async () => {
    const given = routed({ startAgentExecution: () => json(409, { error: 'too many' }) });
    expect(resultText(await call(given, 'run_agent', { message: 'go', notebook_id: NOTEBOOK }))).not.toMatch(
      /was created/
    );
  });

  it('run_agent returns a confirmation job when the route holds the run for the owner', async () => {
    const transport = routed({
      startAgentExecution: () =>
        json(202, {
          status: 'needs_confirmation',
          confirmation_id: CONFIRMATION,
          confirm_url: `${BASE}/confirm/agent-action/${CONFIRMATION}`,
          expires_at: '2026-12-16T01:00:00.000Z',
        }),
    });
    const res = await call(transport, 'run_agent', {
      message: 'read this page',
      notebook_id: NOTEBOOK,
      allowed_tools: ['web_fetch'],
    });
    expect(res.structuredContent).toEqual({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION}`,
      confirm_url: `${BASE}/confirm/agent-action/${CONFIRMATION}`,
      result: { notebook_id: NOTEBOOK },
    });
    expect(transport.call).not.toHaveBeenCalledWith('getAgentExecution', expect.anything());
  });

  it('run_agent fails with the denied tool named when the run calls one', async () => {
    const error = 'Execution stopped: tool "web_fetch" is not permitted.';
    const transport = routed({
      startAgentExecution: accepted,
      getAgentExecution: () => json(200, run({ status: 'failed', error })),
    });
    const res = await call(transport, 'run_agent', { message: 'go', notebook_id: NOTEBOOK });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toContain('"web_fetch"');
  });

  it('run_agent turns the in-flight cap and an org tool refusal into actionable text', async () => {
    const busy = routed({ startAgentExecution: () => json(409, { error: 'too many' }) });
    expect(resultText(await call(busy, 'run_agent', { message: 'go', notebook_id: NOTEBOOK }))).toMatch(
      /stop one \(stop_job\)/
    );
    const org = routed({
      startAgentExecution: () =>
        json(403, { error: 'Tools not allowed by your organization: web_search', errorCode: 'org_tool_not_allowed' }),
    });
    expect(resultText(await call(org, 'run_agent', { message: 'go', notebook_id: NOTEBOOK }))).toMatch(
      /not allowed by your organization: web_search/
    );
  });

  it('run_agent surfaces where a run waiting on the user is answered', async () => {
    const transport = routed({
      startAgentExecution: accepted,
      getAgentExecution: () => json(200, run({ status: 'awaiting_permission' })),
    });
    const res = await call(transport, 'run_agent', { message: 'go', notebook_id: NOTEBOOK, wait_seconds: 3 });
    expect(res.structuredContent).toMatchObject({
      status: 'pending',
      job: `agent_run:${RUN}`,
      result: { execution_id: RUN, web_url: `${BASE}/notebooks/${NOTEBOOK}`, status: 'awaiting_permission' },
    });
  });
});

describe('agent_run job', () => {
  const signal = new AbortController().signal;
  const answering = (routes: Partial<Record<OperationName, () => TransportResponse>>) => {
    const transport = routed(routes);
    return { transport, ctx: makeCtx({ transport }) };
  };

  it('maps each run status', () => {
    const steps = Array.from({ length: AGENT_RUN_STEPS_KEPT + 3 }, (_, i) => ({ type: 'thought', content: `${i}` }));
    const done = agentRunStatus(run({ status: 'completed', answer: 'a', steps, total_iterations: 7 }), BASE);
    expect(done).toMatchObject({
      state: 'done',
      result: { execution_id: RUN, notebook_id: NOTEBOOK, detail: { steps_omitted: 3, total_iterations: 7 } },
    });
    const kept = (done.result as { detail: { untrusted_steps: unknown[] } }).detail.untrusted_steps;
    expect(kept).toHaveLength(AGENT_RUN_STEPS_KEPT);
    expect(kept[0]).toEqual({ type: 'thought', content: '3' });

    const page = 'x'.repeat(AGENT_RUN_STEP_MAX_CHARS + 500);
    const big = agentRunStatus(
      run({ status: 'completed', steps: [{ type: 'observation', content: page, iteration: 1 }] }),
      BASE
    );
    const [capped] = (big.result as { detail: { untrusted_steps: { content: string; iteration: number }[] } }).detail
      .untrusted_steps;
    expect(capped.content).toBe(`${'x'.repeat(AGENT_RUN_STEP_MAX_CHARS)}... [500 chars truncated]`);
    expect(capped.iteration).toBe(1);

    expect(agentRunStatus(run({ status: 'failed', error: 'tool "x" is not permitted' }), BASE)).toEqual({
      state: 'failed',
      error: 'tool "x" is not permitted',
    });
    expect(agentRunStatus(run({ status: 'failed', error: null }), BASE).error).toBe('The agent run failed.');
    expect(agentRunStatus(run({ status: 'aborted' }), BASE)).toEqual({ state: 'cancelled' });
    expect(agentRunStatus(run({ status: 'paused' }), `${BASE}/`).result).toMatchObject({
      web_url: `${BASE}/notebooks/${NOTEBOOK}`,
    });
    for (const status of ['pending', 'running', 'continuing', 'awaiting_subagent', 'something_new']) {
      expect(agentRunStatus(run({ status }), BASE)).toEqual({ state: 'pending' });
    }
  });

  it('polls the run, failing on 404 and other refusals and throwing on a transient status', async () => {
    const missing = answering({ getAgentExecution: () => json(404, {}) });
    expect(await agentRunJob.poll(RUN, missing.ctx, signal)).toEqual({
      state: 'failed',
      error: 'Agent run not found.',
    });
    expect(missing.transport.call).toHaveBeenCalledWith('getAgentExecution', { params: { id: RUN }, signal });
    const refused = answering({ getAgentExecution: () => json(403, {}) });
    expect((await agentRunJob.poll(RUN, refused.ctx, signal)).state).toBe('failed');
    const flaky = answering({ getAgentExecution: () => json(503, {}) });
    await expect(agentRunJob.poll(RUN, flaky.ctx, signal)).rejects.toThrow(/HTTP 503/);
  });

  it('stops through the cancel route: aborted or stopping counts, finished or missing does not', async () => {
    const aborted = answering({
      getAgentExecution: () => json(200, run({ status: 'paused' })),
      cancelAgentExecution: () => json(200, run({ status: 'aborted' })),
    });
    expect(await agentRunJob.stop(RUN, aborted.ctx, signal)).toBe(true);
    expect(aborted.transport.call).toHaveBeenCalledWith('cancelAgentExecution', { params: { id: RUN }, signal });

    const stopping = answering({
      getAgentExecution: () => json(200, run({ status: 'running' })),
      cancelAgentExecution: () => json(202, run({ status: 'running' })),
    });
    expect(await agentRunJob.stop(RUN, stopping.ctx, signal)).toBe(true);
    expect(agentRunJob.stopNote).toMatch(/may still finish/);

    for (const status of ['completed', 'failed', 'aborted']) {
      const finished = answering({ getAgentExecution: () => json(200, run({ status })) });
      expect(await agentRunJob.stop(RUN, finished.ctx, signal)).toBe(false);
      expect(finished.transport.call).not.toHaveBeenCalledWith('cancelAgentExecution', expect.anything());
    }
    const raced = answering({
      getAgentExecution: () => json(200, run({ status: 'running' })),
      cancelAgentExecution: () => json(200, run({ status: 'completed' })),
    });
    expect(await agentRunJob.stop(RUN, raced.ctx, signal)).toBe(false);
    expect(await agentRunJob.stop(RUN, answering({ getAgentExecution: () => json(404, {}) }).ctx, signal)).toBe(false);
  });

  it('names the run an approved agent-run confirmation started', async () => {
    const approved = answering({
      getMcpConfirmation: () =>
        json(200, {
          id: CONFIRMATION,
          status: 'approved',
          operation: 'startAgentExecution',
          result: { execution_id: RUN, session_id: NOTEBOOK },
        }),
    });
    expect(await confirmationJob.poll(CONFIRMATION, approved.ctx, signal)).toMatchObject({
      state: 'done',
      result: { next_job: `agent_run:${RUN}` },
    });
    const deleted = {
      id: CONFIRMATION,
      status: 'approved',
      operation: 'deleteSession',
      result: { execution_id: RUN, session_id: NOTEBOOK },
    };
    const other = answering({ getMcpConfirmation: () => json(200, deleted) });
    expect((await confirmationJob.poll(CONFIRMATION, other.ctx, signal)).result).toEqual(deleted);
  });
});
