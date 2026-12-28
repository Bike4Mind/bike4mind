import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { SESSION_EXPIRED_STOP } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService } from './ChatService';
import { SessionStore } from './SessionStore';
import type { AccessStore } from './tools/AccessStore';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

describe('ChatService recording a project remote hosts', () => {
  let store: SessionStore;
  let service: ChatService;
  let project: string;
  let order: string[];
  let streams: PassThrough[];

  beforeEach(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'b4m-remote-hosts-project-')));
    store = new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-remote-hosts-sessions-')), 'test-model');
    const testOrder: string[] = [];
    const testStreams: PassThrough[] = [];
    order = testOrder;
    streams = testStreams;
    const post = vi.fn(async () => {
      testOrder.push('request');
      const stream = new PassThrough();
      testStreams.push(stream);
      return { data: stream, status: 200 };
    });
    service = new ChatService({
      store,
      access: { list: async () => [] } as unknown as AccessStore,
      logger: { debug: vi.fn(), warn: vi.fn() },
      getApiClient: () =>
        ({
          get: vi.fn().mockResolvedValue({}),
          getAxiosInstance: () => ({ post }),
        }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: () => undefined,
      sandboxNetwork: {
        enabled: async () => false,
        open: async () => null,
        fixRemoteHosts: async folder => {
          // Slow enough that a turn which does not wait sends its request first.
          await new Promise(resolve => setTimeout(resolve, 100));
          testOrder.push(`recorded ${folder}`);
        },
      },
    });
  });

  afterEach(() => {
    service.dispose();
    for (const stream of streams) stream.end();
  });

  async function session(stopReason?: string): Promise<string> {
    const created = await service.createCodeSession({ directory: project, branch: '', workspace: false });
    if (!created.ok) throw new Error(created.error);
    const { id } = created.session;
    if (stopReason) {
      const createdAt = new Date().toISOString();
      await store.appendMessage(id, { id: 'p1', role: 'user', content: 'go', createdAt });
      await store.appendMessage(id, { id: 'a1', role: 'assistant', content: 'partial', createdAt, stopReason });
    }
    return id;
  }

  it.each([
    ['a sent message', undefined, (id: string) => service.send(id, 'go')],
    ['Continue', SESSION_EXPIRED_STOP, (id: string) => service.continueReply(id)],
    ['Regenerate', 'end_turn', (id: string) => service.regenerateReply(id)],
  ] as const)('finishes before the model is asked for anything: %s', async (_name, stopReason, start) => {
    const id = await session(stopReason);
    expect(await start(id)).toMatchObject({ ok: true });
    await vi.waitUntil(() => order.includes('request'), { timeout: 5000, interval: 5 });
    expect(order[0]).toBe(`recorded ${project}`);
  });
});
