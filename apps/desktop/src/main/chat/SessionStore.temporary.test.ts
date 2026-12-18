import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionStore } from './SessionStore';

describe('SessionStore temporary chats', () => {
  let directory: string;
  let store: SessionStore;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'b4m-temporary-'));
    store = new SessionStore(directory, 'test-model');
  });

  it('records a temporary Chat session and reads it back as one', async () => {
    const created = await store.create(undefined, { temporary: true });
    expect(created.temporary).toBe(true);
    expect((await store.get(created.id))?.temporary).toBe(true);
  });

  it('never marks a Code session or a copy of a thread temporary', async () => {
    const code = await store.create(undefined, { temporary: true, mode: 'code' });
    const copy = await store.create(undefined, { temporary: true, messages: [] });
    expect(code.temporary).toBeUndefined();
    expect(copy.temporary).toBeUndefined();
  });

  it('keeps temporary sessions out of the list but still finds them by id', async () => {
    const kept = await store.create();
    const temporary = await store.create(undefined, { temporary: true });
    expect((await store.list()).map(session => session.id)).toEqual([kept.id]);
    expect(await store.temporaryIds()).toEqual([temporary.id]);
    expect(await store.get(temporary.id)).not.toBeNull();
  });

  it('refuses to copy a temporary chat into the local history index', async () => {
    const temporary = await store.create(undefined, { temporary: true });
    expect(await store.setHistoryEnabled(temporary.id, true)).toBeNull();
    expect((await store.get(temporary.id))?.historyEnabled).toBeUndefined();
  });

  describe('leaving', () => {
    it('marks only a temporary chat, and keeps its file until the deletion is committed', async () => {
      const ordinary = await store.create();
      const temporary = await store.create(undefined, { temporary: true });
      expect(await store.markTemporaryForDeletion(ordinary.id)).toBe(false);
      expect(await store.markTemporaryForDeletion(temporary.id)).toBe(true);
      expect(await store.get(temporary.id)).not.toBeNull();
      expect(store.isPendingTemporaryDeletion(temporary.id)).toBe(true);
    });

    it('Undo clears the mark so the chat is kept', async () => {
      const temporary = await store.create(undefined, { temporary: true });
      await store.markTemporaryForDeletion(temporary.id);
      expect(store.restoreTemporary(temporary.id)).toBe(true);
      expect(store.isPendingTemporaryDeletion(temporary.id)).toBe(false);
      expect(store.restoreTemporary(temporary.id)).toBe(false);
      expect(await store.get(temporary.id)).not.toBeNull();
    });
  });

  it('reports the temporary chats an earlier run left behind, once, when a scope folder is first used', async () => {
    const scope = () => ({ environmentUrl: 'http://localhost:3000', accountId: 'account-alice' });
    const earlier = new SessionStore(directory, 'test-model', 'launch-one', scope);
    const left = await earlier.create(undefined, { temporary: true });
    await earlier.create();

    const next = new SessionStore(directory, 'test-model', 'launch-two', scope);
    const leftover = vi.fn();
    next.onTemporaryLeftover = leftover;
    await next.list();
    await vi.waitFor(() => expect(leftover).toHaveBeenCalledExactlyOnceWith([left.id]));
    await next.list();
    expect(leftover).toHaveBeenCalledTimes(1);
  });

  it('does not report a temporary chat created in this run as left behind', async () => {
    const scope = () => ({ environmentUrl: 'http://localhost:3000', accountId: 'account-alice' });
    const live = new SessionStore(directory, 'test-model', 'launch-one', scope);
    const leftover = vi.fn();
    live.onTemporaryLeftover = leftover;
    await live.create(undefined, { temporary: true });
    await live.list();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(leftover).not.toHaveBeenCalled();
  });

  it('deletes a temporary chat left in another account folder, and keeps the signed-in one for the normal purge', async () => {
    let account = 'account-alice';
    const scope = () => ({ environmentUrl: 'http://localhost:3000', accountId: account });
    const shared = new SessionStore(directory, 'test-model', 'launch-one', scope);
    const alices = await shared.create(undefined, { temporary: true });
    account = 'account-bob';
    const bobs = await shared.create(undefined, { temporary: true });

    await shared.removeTemporaryInOtherScopes();
    expect(await shared.get(bobs.id)).not.toBeNull();
    account = 'account-alice';
    expect(await shared.get(alices.id)).toBeNull();
  });
});
