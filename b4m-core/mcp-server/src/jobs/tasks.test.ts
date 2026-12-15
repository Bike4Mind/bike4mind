import {
  CallToolResultV2Schema,
  GetTaskResultV2Schema,
  TASKS_EXTENSION_ID_V2,
} from '@modelcontextprotocol/ext-tasks/core/v2';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  McpServer,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ToolContext } from '../context';
import { registerBike4MindTools } from '../register';
import { needsConfirmation, pending } from '../results';
import { json, makeCtx, mockTransport } from '../testUtils';
import { JOB_KINDS } from './registry';
import { createJobTasksExtension, TASK_POLL_INTERVAL_MS } from './tasks';
import type { JobKind } from './types';

const IMAGE_ID = '64b7f0c2a1b2c3d4e5f60718';
const IMAGE_JOB = `image_job:${IMAGE_ID}`;
const CONFIRMATION_ID = '6f1c2a9e-3b7d-4c1e-9a0f-2d5b8e7c4a11';
const CONFIRM_URL = 'https://app.example.com/mcp/confirm/abc';
const CREATED_AT = '2026-11-06T11:30:00.000Z';
const STARTED_AT = '2026-11-06T11:30:01.000Z';
const FINISHED_AT = '2026-11-06T11:30:09.000Z';
const MODERN = '2026-07-28';
const TASKS = { extensions: { [TASKS_EXTENSION_ID_V2]: {} } };

/** The hosted shape: a fresh server per request, the extension on the 2026-07-28 era only. */
function handlerFor(ctx: ToolContext) {
  return createMcpHandler(({ era }) => {
    const server = new McpServer(
      { name: 'test', version: '0.0.0' },
      { extensions: era === 'modern' ? [createJobTasksExtension(ctx)] : [] }
    );
    registerBike4MindTools(server, ctx);
    server.registerTool('ask_first', { inputSchema: z.object({}) }, async () =>
      needsConfirmation(`confirmation:${CONFIRMATION_ID}`, CONFIRM_URL)
    );
    server.registerTool('pending_error', { inputSchema: z.object({}) }, async () => ({
      ...pending(IMAGE_JOB),
      isError: true,
    }));
    return server;
  });
}

type Rpc = { result?: Record<string, unknown>; error?: { code: number; message: string } };

/** What an ext-tasks client does with a completed tasks/get: decode the task, then its result as a tool result. */
function decodeCompleted(result: Record<string, unknown> | undefined) {
  expect(GetTaskResultV2Schema.safeParse(result).success).toBe(true);
  const inner = CallToolResultV2Schema.safeParse(result?.result);
  expect(inner.error).toBeUndefined();
  return inner.data;
}

/** One 2026-07-28 request, with the headers the per-request envelope requires. */
async function modern(
  ctx: ToolContext,
  method: string,
  params: Record<string, unknown>,
  { caps = TASKS as object, name }: { caps?: object; name?: string } = {}
): Promise<Rpc> {
  const body = {
    jsonrpc: '2.0',
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        [PROTOCOL_VERSION_META_KEY]: MODERN,
        [CLIENT_INFO_META_KEY]: { name: 'test-client', version: '0.0.0' },
        [CLIENT_CAPABILITIES_META_KEY]: caps,
      },
    },
  };
  const res = await handlerFor(ctx).fetch(
    new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN,
        'mcp-method': method,
        ...(name ? { 'mcp-name': name } : {}),
      },
      body: JSON.stringify(body),
    })
  );
  return (await res.json()) as Rpc;
}

/** A 2025-06-18 stateless tools/call; the legacy leg answers over SSE. */
async function legacyCall(ctx: ToolContext, name: string, args: Record<string, unknown>): Promise<Rpc> {
  const res = await handlerFor(ctx).fetch(
    new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
  );
  const data = (await res.text()).split('\n').find(line => line.startsWith('data: '));
  return JSON.parse(data!.slice('data: '.length)) as Rpc;
}

const callTool = (ctx: ToolContext, name: string, args: Record<string, unknown>, caps?: object) =>
  modern(ctx, 'tools/call', { name, arguments: args }, { caps, name });
const getTask = (ctx: ToolContext, taskId: string) => modern(ctx, 'tasks/get', { taskId }, { name: taskId });
const cancelTask = (ctx: ToolContext, taskId: string) => modern(ctx, 'tasks/cancel', { taskId }, { name: taskId });

const startImage = { prompt: 'a red bicycle', model: 'gpt-image-1', wait_seconds: 0 };

/** A transport that starts an image job, then answers each getImageJob with the next of `states`. */
function imageTransport(states: Record<string, unknown>[]) {
  return mockTransport(async op => {
    if (op === 'createImageJob') return json(202, { data: [{ id: IMAGE_ID, state: 'pending' }] });
    if (op === 'getImageJob')
      return json(200, {
        id: IMAGE_ID,
        state: 'running',
        created_at: CREATED_AT,
        updated_at: STARTED_AT,
        ...states.shift(),
      });
    if (op === 'cancelImageJob') return json(200, { id: IMAGE_ID, state: 'running' });
    return json(404, {});
  });
}

const httpCtx = (transport: ReturnType<typeof mockTransport>) =>
  makeCtx({ transport, kind: 'http', waitBudgetSeconds: 25 });

describe('Tasks extension', () => {
  it.each(['tasks/get', 'tasks/cancel'])('requires the Tasks capability on %s', async method => {
    const transport = mockTransport();
    const res = await modern(httpCtx(transport), method, { taskId: IMAGE_JOB }, { caps: {}, name: IMAGE_JOB });

    expect(res.error).toMatchObject({
      code: -32021,
      data: { requiredCapabilities: TASKS },
    });
    expect(transport.call).not.toHaveBeenCalled();
  });

  it('advertises the extension on server/discover', async () => {
    const res = await modern(httpCtx(mockTransport()), 'server/discover', {});
    expect(res.result?.capabilities).toMatchObject({ extensions: { [TASKS_EXTENSION_ID_V2]: {} } });
  });

  it('starts, polls and completes an image job as a task', async () => {
    const transport = imageTransport([
      { state: 'pending', updated_at: CREATED_AT },
      { state: 'running' },
      { state: 'running' },
      {
        state: 'succeeded',
        updated_at: FINISHED_AT,
        output: { availability: 'ready', url: 'https://storage.example.com/i.png', content_type: 'image/png' },
      },
    ]);
    const ctx = httpCtx(transport);

    const started = await callTool(ctx, 'generate_image', startImage);
    expect(started.result).toMatchObject({
      resultType: 'task',
      taskId: IMAGE_JOB,
      status: 'working',
      ttlMs: null,
      pollIntervalMs: TASK_POLL_INTERVAL_MS,
      createdAt: CREATED_AT,
      lastUpdatedAt: CREATED_AT,
    });

    for (let poll = 0; poll < 2; poll++) {
      expect((await getTask(ctx, IMAGE_JOB)).result).toMatchObject({
        resultType: 'complete',
        taskId: IMAGE_JOB,
        status: 'working',
        createdAt: CREATED_AT,
        lastUpdatedAt: STARTED_AT,
      });
    }

    const done = await getTask(ctx, IMAGE_JOB);
    expect(done.result).toMatchObject({
      resultType: 'complete',
      status: 'completed',
      createdAt: CREATED_AT,
      lastUpdatedAt: FINISHED_AT,
      result: { structuredContent: { status: 'done', result: { url: 'https://storage.example.com/i.png' } } },
    });
    expect(decodeCompleted(done.result)).toMatchObject({ resultType: 'complete' });
    // The same links the inline result carries.
    expect((done.result?.result as { content: unknown[] }).content).toContainEqual({
      type: 'resource_link',
      uri: 'https://storage.example.com/i.png',
      name: 'image',
      mimeType: 'image/png',
    });
    // A bounded initial read, then one upstream read per tasks/get.
    expect(transport.call.mock.calls.filter(([op]) => op === 'getImageJob')).toHaveLength(4);
  });

  it.each([404, 503, 200])(
    'keeps the legacy job envelope if the first status read cannot confirm timestamps (%i)',
    async status => {
      const transport = mockTransport(async op =>
        op === 'createImageJob'
          ? json(202, { data: [{ id: IMAGE_ID, state: 'pending' }] })
          : json(status, { id: IMAGE_ID, state: 'running' })
      );
      const res = await callTool(httpCtx(transport), 'generate_image', startImage);
      expect(res.result).toMatchObject({
        resultType: 'complete',
        structuredContent: { status: 'pending', job: IMAGE_JOB, result: { image_job_id: IMAGE_ID } },
      });
      expect(res.result).not.toHaveProperty('taskId');
      expect(transport.call.mock.calls.map(([op]) => op)).toEqual(['createImageJob', 'getImageJob']);
    }
  );

  it('reports a failed job as a completed task with a tool error', async () => {
    const ctx = httpCtx(imageTransport([{ id: IMAGE_ID, state: 'failed', error: { message: 'Model refused.' } }]));
    const res = await getTask(ctx, IMAGE_JOB);
    expect(res.result).toMatchObject({ status: 'completed', result: { isError: true } });
    expect(JSON.stringify(res.result)).toContain('Model refused.');
    expect(decodeCompleted(res.result)).toMatchObject({ resultType: 'complete', isError: true });
  });

  it('answers Invalid params for a well-formed task whose job does not exist', async () => {
    const res = await getTask(httpCtx(mockTransport(async () => json(404, {}))), IMAGE_JOB);
    expect(res.error?.code).toBe(-32602);
    expect(res.result).toBeUndefined();
  });

  it('reports a transient upstream error without publishing invented timestamps', async () => {
    const ctx = httpCtx(mockTransport(async () => json(503, {})));
    const res = await getTask(ctx, IMAGE_JOB);
    expect(res.result).toBeUndefined();
    expect(res.error).toMatchObject({ code: -32603, message: expect.stringContaining('HTTP 503') });
  });

  it('retries one transient poll failure and returns the stored timestamps', async () => {
    const transport = mockTransport(async () => json(503, {}));
    transport.call
      .mockResolvedValueOnce(json(503, {}))
      .mockResolvedValueOnce(
        json(200, { id: IMAGE_ID, state: 'running', created_at: CREATED_AT, updated_at: STARTED_AT })
      );

    const res = await getTask(httpCtx(transport), IMAGE_JOB);
    expect(res.result).toMatchObject({ status: 'working', createdAt: CREATED_AT, lastUpdatedAt: STARTED_AT });
    expect(transport.call).toHaveBeenCalledTimes(2);
  });

  it('cancels an image job through the job kind, then reports it cancelled', async () => {
    const transport = imageTransport([{ id: IMAGE_ID, state: 'cancelled' }]);
    const ctx = httpCtx(transport);
    const res = await cancelTask(ctx, IMAGE_JOB);
    expect(res.result).toMatchObject({ resultType: 'complete' });
    expect(transport.call).toHaveBeenCalledWith(
      'cancelImageJob',
      expect.objectContaining({ params: { id: IMAGE_ID } })
    );
    expect((await getTask(ctx, IMAGE_JOB)).result).toMatchObject({
      resultType: 'complete',
      taskId: IMAGE_JOB,
      status: 'cancelled',
    });
  });

  it('reports a stopped chat as a cancelled task and keeps its legacy wait result', async () => {
    const job = `chat_reply:${IMAGE_ID}`;
    let stopped = false;
    const ctx = httpCtx(
      mockTransport(async op => {
        if (op === 'sendChatMessage') return json(200, { id: IMAGE_ID, status: 'queued' });
        if (op === 'stopQuest') {
          stopped = true;
          return json(200, { status: 'stopped' });
        }
        return json(200, {
          id: IMAGE_ID,
          status: stopped ? 'stopped' : 'running',
          createdAt: CREATED_AT,
          updatedAt: stopped ? FINISHED_AT : STARTED_AT,
        });
      })
    );
    const started = await callTool(ctx, 'send_message', { message: 'Hello', wait_seconds: 0 });
    expect(started.result).toMatchObject({ resultType: 'task', taskId: job, status: 'working' });
    expect((await cancelTask(ctx, job)).result?.resultType).toBe('complete');
    const cancelled = (await getTask(ctx, job)).result;
    expect(cancelled).toMatchObject({
      status: 'cancelled',
      createdAt: CREATED_AT,
      lastUpdatedAt: FINISHED_AT,
    });
    expect(GetTaskResultV2Schema.safeParse(cancelled).success).toBe(true);
    expect(cancelled).not.toHaveProperty('result');
    const waited = await legacyCall(ctx, 'wait_for_job', { jobs: [job] });
    expect(waited.result?.structuredContent).toEqual({
      status: 'done',
      result: { jobs: [{ job, state: 'failed', error: 'The reply was stopped.' }] },
    });
  });

  it('starts a function task from the timestamps on its polling resource', async () => {
    const ctx = httpCtx(
      mockTransport(async op =>
        op === 'invokeFunction'
          ? json(202, { call_id: IMAGE_ID, status: 'queued' })
          : json(200, {
              call_id: IMAGE_ID,
              status: 'running',
              created_at: CREATED_AT,
              updated_at: STARTED_AT,
            })
      )
    );
    const res = await callTool(ctx, 'call_function', { function_id: IMAGE_ID, input: {}, wait_seconds: 0 });
    expect(res.result).toMatchObject({
      resultType: 'task',
      taskId: `function_call:${IMAGE_ID}`,
      status: 'working',
      ttlMs: 86_400_000,
      createdAt: CREATED_AT,
      lastUpdatedAt: STARTED_AT,
    });
  });

  it('answers an image job already rendering with an error, not an acknowledgement', async () => {
    const ctx = httpCtx(mockTransport(async () => json(409, {})));
    const res = await cancelTask(ctx, IMAGE_JOB);
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe(-32602);
    expect(res.error?.message).toContain('already rendering');
  });

  it('answers a stop the upstream fails as an internal error', async () => {
    const res = await cancelTask(httpCtx(mockTransport(async () => json(500, {}))), IMAGE_JOB);
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe(-32603);
    expect(res.error?.message).toContain('HTTP 500');
  });

  it('answers a research run, which cannot be stopped, as invalid params', async () => {
    const res = await cancelTask(
      httpCtx(mockTransport()),
      'research_run:64b7f0c2a1b2c3d4e5f60719.64b7f0c2a1b2c3d4e5f6071a'
    );
    expect(res.error?.code).toBe(-32602);
    expect(res.error?.message).toContain('cannot be stopped');
  });

  it.each(['nope:1', 'image_job:not-an-id', 'image_job:'])(
    'refuses task id %j without touching the transport',
    async taskId => {
      const transport = mockTransport();
      const ctx = httpCtx(transport);
      for (const res of [await getTask(ctx, taskId), await cancelTask(ctx, taskId)]) {
        expect(res.error?.code).toBe(-32602);
      }
      expect(transport.call).not.toHaveBeenCalled();
    }
  );

  it('uses the durable research run transition times exposed by the registry', async () => {
    const run = {
      id: IMAGE_ID,
      status: 'running',
      created_at: CREATED_AT,
      started_at: STARTED_AT,
      completed_at: null,
    };
    const transport = mockTransport(async () => json(200, { data: run }));
    const job = `research_run:${IMAGE_ID}.${IMAGE_ID}`;
    expect((await getTask(httpCtx(transport), job)).result).toMatchObject({
      status: 'working',
      createdAt: CREATED_AT,
      lastUpdatedAt: STARTED_AT,
    });
    expect(transport.call.mock.calls.map(([op]) => op)).toEqual(['getDataLakeResearchRun']);
  });

  it('serves a job kind added to the registry with no other change', async () => {
    const kinds = JOB_KINDS as Record<string, JobKind>;
    kinds.test_kind = {
      kind: 'test_kind',
      idSchema: z.string().regex(/^\d+$/),
      poll: async () => ({
        state: 'done',
        result: { answer: 42 },
        timestamps: { createdAt: CREATED_AT, lastUpdatedAt: FINISHED_AT },
      }),
      stop: async () => true,
    };
    try {
      const res = await getTask(httpCtx(mockTransport()), 'test_kind:7');
      expect(res.result).toMatchObject({
        status: 'completed',
        result: { structuredContent: { result: { answer: 42 } } },
      });
    } finally {
      delete kinds.test_kind;
    }
  });

  it('leaves a confirmation as the envelope, so the model sees confirm_url', async () => {
    const res = await callTool(httpCtx(mockTransport()), 'ask_first', {});
    expect(res.result).toMatchObject({ resultType: 'complete' });
    expect(res.result).not.toHaveProperty('taskId');
    expect(res.result?.structuredContent).toEqual({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION_ID}`,
      confirm_url: CONFIRM_URL,
    });
  });

  it('leaves a tool error alone even when its body looks pending', async () => {
    const res = await callTool(httpCtx(mockTransport()), 'pending_error', {});
    expect(res.result).toMatchObject({ resultType: 'complete', isError: true });
    expect(res.result).not.toHaveProperty('taskId');
  });

  it('leaves a result that settled inline as a plain tool result', async () => {
    const ctx = httpCtx(mockTransport(async () => json(200, { name: 'Ada', email: 'ada@example.com' })));
    const res = await callTool(ctx, 'about_bike4mind', {});
    expect(res.result?.resultType).toBe('complete');
    expect(res.result).toHaveProperty('content');
  });

  describe('clients without Tasks are unaffected', () => {
    const envelope = { status: 'pending', job: IMAGE_JOB, result: { image_job_id: IMAGE_ID } };

    it('a 2026-07-28 client without the extension gets the job envelope', async () => {
      const res = await callTool(httpCtx(imageTransport([])), 'generate_image', startImage, {});
      expect(res.result?.resultType).toBe('complete');
      expect(res.result?.structuredContent).toEqual(envelope);
      expect(res.result).not.toHaveProperty('taskId');
    });

    it('a 2025-06-18 client gets the same envelope', async () => {
      const res = await legacyCall(httpCtx(imageTransport([])), 'generate_image', startImage);
      expect(res.result?.structuredContent).toEqual(envelope);
      expect(res.result).not.toHaveProperty('resultType');
    });
  });
});

afterEach(() => {
  expect(Object.hasOwn(JOB_KINDS, 'test_kind')).toBe(false);
});
