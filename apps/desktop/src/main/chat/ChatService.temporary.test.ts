import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachmentStore } from './AttachmentStore';
import { ChatService } from './ChatService';
import { MessageQueue } from './MessageQueue';
import { SessionStore } from './SessionStore';
import type { AccessStore } from './tools/AccessStore';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

describe('ChatService temporary chats', () => {
  let store: SessionStore;
  let service: ChatService;

  beforeEach(async () => {
    store = new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-temporary-svc-')), 'test-model');
    service = new ChatService({
      store,
      attachments: new AttachmentStore(await mkdtemp(join(tmpdir(), 'b4m-temporary-att-')), {
        debug: vi.fn(),
        warn: vi.fn(),
      }),
      access: { list: async () => [] } as unknown as AccessStore,
      logger: { debug: vi.fn((_message: string) => undefined), warn: vi.fn((_message: string) => undefined) },
      queue: new MessageQueue(() => undefined),
      getApiClient: () => ({ get: vi.fn().mockResolvedValue({}) }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: () => undefined,
    });
  });

  it('keeps a left chat on disk until its deletion is committed, then removes it', async () => {
    const { id } = await store.create(undefined, { temporary: true });
    expect(await service.leaveTemporarySession(id)).toBe(true);
    expect(await store.get(id)).not.toBeNull();

    await service.commitTemporaryDeletion(id);
    expect(await store.get(id)).toBeNull();
  });

  it('Undo keeps the file, and a commit that arrives afterwards deletes nothing', async () => {
    const { id } = await store.create(undefined, { temporary: true });
    await service.leaveTemporarySession(id);
    expect(service.restoreTemporary(id)).toBe(true);

    await service.commitTemporaryDeletion(id);
    expect(await store.get(id)).not.toBeNull();
  });

  it('refuses to leave a session that is not temporary, or a malformed id', async () => {
    const { id } = await store.create();
    expect(await service.leaveTemporarySession(id)).toBe(false);
    expect(await service.leaveTemporarySession('../escape')).toBe(false);
    await service.commitTemporaryDeletion(id);
    expect(await store.get(id)).not.toBeNull();
  });

  it('purges every temporary chat and nothing else', async () => {
    const kept = await store.create();
    const first = await store.create(undefined, { temporary: true });
    const second = await store.create(undefined, { temporary: true });

    await service.purgeTemporarySessions();

    expect(await store.get(first.id)).toBeNull();
    expect(await store.get(second.id)).toBeNull();
    expect(await store.get(kept.id)).not.toBeNull();
  });

  it('purges only the named chats, and one that cannot be deleted does not stop the rest', async () => {
    const first = await store.create(undefined, { temporary: true });
    const second = await store.create(undefined, { temporary: true });

    await service.purgeTemporarySessions(['../escape', first.id]);

    expect(await store.get(first.id)).toBeNull();
    expect(await store.get(second.id)).not.toBeNull();
  });
});
