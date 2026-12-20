import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionStore, type SessionWriteObserver } from './SessionStore';
import { type SessionScope, sessionScopeKey } from './sessionScope';

const MODEL = 'test-model';

describe('SessionStore write observer', () => {
  let root: string;
  let observer: { written: ReturnType<typeof vi.fn>; removed: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'b4m-sessions-observer-'));
    observer = { written: vi.fn(), removed: vi.fn() };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('reports create, archive and delete in an unscoped store under the default key', async () => {
    const store = new SessionStore(root, MODEL);
    store.setWriteObserver(observer as SessionWriteObserver);
    const { id } = await store.create(MODEL, { mode: 'chat', title: 'Moon' });
    await store.setArchived(id, true);
    await store.delete(id);

    expect(observer.written).toHaveBeenCalledTimes(2);
    expect(observer.written.mock.calls.map(([session, scope]) => [session.id, scope])).toEqual([
      [id, 'default'],
      [id, 'default'],
    ]);
    expect(observer.written.mock.calls[1][0].archived).toBe(true);
    expect(observer.removed).toHaveBeenCalledWith(id, 'default');
  });

  it('reports an import and its removal under the account scope key', async () => {
    const scope: SessionScope = { environmentUrl: 'https://app.example.com', accountId: 'account-a' };
    const store = new SessionStore(root, MODEL, 'launch', () => scope);
    store.setWriteObserver(observer as SessionWriteObserver);
    const key = sessionScopeKey(scope);
    const created = await store.create(MODEL, { mode: 'chat' });
    const session = (await store.get(created.id))!;
    observer.written.mockClear();

    await store.putImported({
      ...session,
      id: 'imported-1',
      importOrigin: {
        kind: 'b4m-web',
        sourceId: 'nb1',
        importedAt: '2026-01-01T00:00:00.000Z',
        sourceUpdatedAt: '2026-01-01T00:00:00.000Z',
      },
    } as typeof session);
    expect(observer.written).toHaveBeenCalledWith(expect.objectContaining({ id: 'imported-1' }), key);

    await expect(store.deleteImported('imported-1', key)).resolves.toBe('removed');
    expect(observer.removed).toHaveBeenCalledWith('imported-1', key);
  });

  it('keeps the write when the observer throws', async () => {
    const store = new SessionStore(root, MODEL);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.setWriteObserver({
      written: () => {
        throw new Error('boom');
      },
      removed: () => {},
    });
    const { id } = await store.create(MODEL, { mode: 'chat', title: 'Kept' });
    expect((await store.get(id))?.title).toBe('Kept');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
    warn.mockRestore();
  });
});
