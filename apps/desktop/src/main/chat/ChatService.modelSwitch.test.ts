import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { ChatStreamEvent } from '@shared/chat';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService } from './ChatService';
import type { ModelCatalog } from './ModelCatalog';
import { SessionStore } from './SessionStore';
import type { AccessStore } from './tools/AccessStore';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

const frame = (payload: unknown) => `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;

const MODELS = [
  { id: 'test-model', name: 'Frontier', backend: 'anthropic' },
  { id: 'cheap-model', name: 'Cheap', backend: 'anthropic' },
];

const refusal = (reason: 'daily_limit' | 'out_of_credits', offer = true) =>
  Object.assign(new Error('refused'), {
    isAxiosError: true,
    response: {
      status: reason === 'daily_limit' ? 429 : 422,
      data: JSON.stringify({
        error: 'Limit reached',
        errorCode: reason === 'daily_limit' ? 'daily_free_limit_reached' : 'insufficient_credits',
        ...(offer ? { model_switch: { from: 'test-model', to: 'cheap-model', reason } } : {}),
      }),
    },
  });

type Body = { model: string; sessionId?: string; messages: unknown[] };

describe('ChatService model switch at a credit limit', () => {
  let service: ChatService;
  let events: ChatStreamEvent[];
  let turns: Body[];
  let answer: (body: Body, turn: number) => unknown[] | Error;

  beforeEach(async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-switch-')));
    await writeFile(join(root, 'tiny.txt'), 'z', 'utf8');
    const emitted: ChatStreamEvent[] = [];
    const sent: Body[] = [];
    events = emitted;
    turns = sent;
    const post = vi.fn(async (_url: string, body: Body) => {
      // Requests that are not the conversation's turn, such as naming it.
      if (!body.sessionId) throw new Error('not a turn');
      sent.push(body);
      const reply = answer(body, sent.length);
      if (reply instanceof Error) throw reply;
      const stream = new PassThrough();
      reply.forEach(event => stream.write(frame(event)));
      stream.write(frame('[DONE]'));
      return { data: stream, status: 200 };
    });
    service = new ChatService({
      store: new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-switch-sessions-')), 'test-model'),
      models: {
        list: async () => ({ models: MODELS }),
        cached: () => MODELS,
        cachedLocked: (id: string) => (id === 'web-only' ? { id, name: 'Web Only' } : undefined),
      } as unknown as ModelCatalog,
      access: { list: async () => [root] } as unknown as AccessStore,
      logger: { debug: vi.fn(), warn: vi.fn() },
      getApiClient: () =>
        ({
          get: vi.fn().mockResolvedValue({}),
          getAxiosInstance: () => ({ post }),
        }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: event => emitted.push(event),
    });
  });

  const notices = () => events.filter(event => event.type === 'context-notice');
  const waitForReply = (text: string) =>
    vi.waitUntil(() => events.some(event => event.type === 'done' && event.content.includes(text)), {
      timeout: 3000,
      interval: 5,
    });

  it.each([
    ['daily_limit', 'free limit'],
    ['out_of_credits', 'out of credits'],
  ] as const)('answers on the low-cost model and stays there (%s)', async (reason, words) => {
    answer = body => (body.model === 'test-model' ? refusal(reason) : [{ type: 'content', text: 'cheap answer' }]);
    const { id } = await service.createSession();
    await service.send(id, 'hello');
    await waitForReply('cheap answer');

    expect(turns.map(turn => turn.model)).toEqual(['test-model', 'cheap-model']);
    const session = await service.getSession(id);
    expect(session?.model).toBe('cheap-model');
    expect(session?.messages.map(message => message.role)).toEqual(['user', 'assistant']);
    expect(session?.messages[1]).toMatchObject({ content: 'cheap answer', model: 'cheap-model' });
    expect(session?.messages[1].error).toBeUndefined();
    expect(events.some(event => event.type === 'error')).toBe(false);
    expect(notices()).toMatchObject([{ kind: 'model-switch', message: expect.stringContaining(words) }]);
  });

  it.each([
    ['web-only', 'Free accounts can use Web Only in web chat, but not here. Switched this conversation to Frontier.'],
    ['gone', 'gone is not available on this server. Switched this conversation to Frontier.'],
  ])('moves a conversation off a model it cannot use here and says why (%s)', async (model, notice) => {
    answer = () => [{ type: 'content', text: 'frontier answer' }];
    const { id } = await service.createSession();
    await service.setSessionModel(id, model);
    expect(await service.send(id, 'hello')).toMatchObject({ ok: true, notice });
    await waitForReply('frontier answer');
    expect(turns.map(turn => turn.model)).toEqual(['test-model']);
  });

  it('keeps the tool work done before a limit reached mid-turn, in one reply', async () => {
    answer = (body, turn) => {
      if (body.model === 'cheap-model') return [{ type: 'content', text: 'finished cheaply' }];
      return turn === 1
        ? [
            {
              type: 'tool_use',
              tools: [{ id: 'call_1', name: 'glob_files', arguments: JSON.stringify({ pattern: '*' }) }],
            },
          ]
        : refusal('out_of_credits');
    };
    const { id } = await service.createSession();
    await service.send(id, 'what is here?');
    await waitForReply('finished cheaply');

    expect(turns.map(turn => turn.model)).toEqual(['test-model', 'test-model', 'cheap-model']);
    expect(JSON.stringify(turns[2].messages)).toContain('tiny.txt');
    const session = await service.getSession(id);
    expect(session?.messages.map(message => message.role)).toEqual(['user', 'assistant']);
    expect(session?.messages[1].toolCalls).toHaveLength(1);
  });

  it('reports the refusal as before when the server names no model', async () => {
    answer = () => refusal('out_of_credits', false);
    const { id } = await service.createSession();
    await service.send(id, 'hello');
    await vi.waitUntil(() => events.some(event => event.type === 'error'), { timeout: 3000, interval: 5 });

    expect(turns).toHaveLength(1);
    expect((await service.getSession(id))?.model).toBe('test-model');
    expect(notices()).toEqual([]);
  });
});
