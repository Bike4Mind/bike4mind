import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { ChatSession } from '@shared/chat';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ChatService } from './ChatService';
import { AttachmentStore } from './AttachmentStore';
import { MessageQueue } from './MessageQueue';
import { SessionStore } from './SessionStore';
import type { SkillCatalog } from './skills/SkillCatalog';
import type { AccessStore } from './tools/AccessStore';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

const NOW = '2026-01-01T00:00:00.000Z';

const webChat = (id: string, overrides: Partial<ChatSession> = {}): ChatSession => ({
  id,
  title: 'Notebook',
  model: 'claude-sonnet',
  createdAt: NOW,
  updatedAt: NOW,
  mode: 'chat',
  approvalMode: 'ask',
  reasoningEffort: 'default',
  importOrigin: { kind: 'b4m-web', sourceId: 'nb1', importedAt: NOW, sourceUpdatedAt: NOW },
  messages: [],
  ...overrides,
});

/** Knows one skill, `web-summary`, that the model may run. */
const skills = {
  get: async (_root: string | null, name: string) => (name === 'web-summary' ? { name } : null),
  forModel: async () => [{ name: 'web-summary' }],
  readableDirectories: async () => [],
} as unknown as SkillCatalog;

describe('ChatService web chats', () => {
  let store: SessionStore;
  let discardUnsentWebNotebook: Mock<(notebookId: string) => Promise<void>>;
  let logger: { debug: Mock<(message: string) => void>; warn: Mock<(message: string) => void> };
  let deps: ConstructorParameters<typeof ChatService>[0];

  const build = (extra: Partial<typeof deps> = {}) => new ChatService({ ...deps, ...extra });

  beforeEach(async () => {
    store = new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-webchat-')), 'test-model');
    discardUnsentWebNotebook = vi.fn(async (_notebookId: string) => undefined);
    logger = { debug: vi.fn((_message: string) => undefined), warn: vi.fn((_message: string) => undefined) };
    deps = {
      store,
      attachments: new AttachmentStore(await mkdtemp(join(tmpdir(), 'b4m-webchat-att-')), {
        debug: vi.fn(),
        warn: vi.fn(),
      }),
      access: { list: async () => [] } as unknown as AccessStore,
      logger,
      queue: new MessageQueue(() => undefined),
      getApiClient: () => ({ get: vi.fn().mockResolvedValue({}) }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: () => undefined,
      discardUnsentWebNotebook,
    };
  });

  describe('firstSendStaysLocal', () => {
    it('is false for a plain prompt', async () => {
      expect(await build({ skills }).firstSendStaysLocal({ prompt: 'hello', attachments: 0 })).toBe(false);
    });

    it('is true when attachments ride along, even without a skills catalog', async () => {
      expect(await build().firstSendStaysLocal({ prompt: 'hello', attachments: 1 })).toBe(true);
    });

    it('is true for a /skill invocation', async () => {
      expect(
        await build({ skills }).firstSendStaysLocal({ prompt: '/web-summary https://x.test', attachments: 0 })
      ).toBe(true);
    });

    it('is true when a known skill is named mid-message', async () => {
      expect(
        await build({ skills }).firstSendStaysLocal({ prompt: 'please run /web-summary on this', attachments: 0 })
      ).toBe(true);
    });

    it('is false for a slash word that is not a skill', async () => {
      expect(await build({ skills }).firstSendStaysLocal({ prompt: 'see /etc for it', attachments: 0 })).toBe(false);
    });

    it('is false without a skills catalog, which cannot tell a skill from any slash word', async () => {
      expect(await build().firstSendStaysLocal({ prompt: 'run /web-summary please', attachments: 0 })).toBe(false);
    });
  });

  describe('deleting an unsent web chat', () => {
    it('discards the empty web notebook after the local delete', async () => {
      await store.putImported(webChat('bw-scope-nb1'));
      const service = build();

      await service.deleteSession('bw-scope-nb1');

      expect(await store.get('bw-scope-nb1')).toBeNull();
      expect(discardUnsentWebNotebook).toHaveBeenCalledExactlyOnceWith('nb1');
    });

    it('does not discard the notebook of a linked chat that has messages', async () => {
      await store.putImported(
        webChat('bw-scope-nb1', {
          messages: [{ id: 'bw-q1-p', role: 'user', content: 'hi', createdAt: NOW }],
        })
      );

      await build().deleteSession('bw-scope-nb1');

      expect(discardUnsentWebNotebook).not.toHaveBeenCalled();
    });

    it('does not discard anything for a normal local chat', async () => {
      const created = await store.create('test-model');

      await build().deleteSession(created.id);

      expect(await store.get(created.id)).toBeNull();
      expect(discardUnsentWebNotebook).not.toHaveBeenCalled();
    });

    it('still deletes locally, and only warns, when the server cleanup fails', async () => {
      await store.putImported(webChat('bw-scope-nb1'));
      discardUnsentWebNotebook.mockRejectedValueOnce(new Error('offline'));

      await build().deleteSession('bw-scope-nb1');

      expect(await store.get('bw-scope-nb1')).toBeNull();
      await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('offline')));
    });
  });
});
