import { describe, it, expect, beforeEach, vi } from 'vitest';
import { z } from 'zod';
import { LEGACY_DRAFT_QUARANTINE_PREFIX } from '../utils/legacyDraftRecovery';

vi.mock('idb-keyval', () => ({ del: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../utils/dexie', () => ({ dexie: { delete: vi.fn().mockResolvedValue(undefined) } }));
vi.mock('../utils/tagCache', () => ({ tagCacheManager: { clearAllCaches: vi.fn().mockResolvedValue(undefined) } }));

import { useChatInput, NEW_NOTEBOOK_DRAFT_KEY } from './useChatInput';
import { resetSignedInUserIdForTests, setSignedInUserId } from '../utils/identityScopedStorage';
import { clearClientCaches } from '../utils/clearClientCaches';

function persistedDrafts() {
  return JSON.parse(localStorage.getItem('chat-input-drafts') ?? 'null')?.state;
}

beforeEach(() => {
  localStorage.clear();
  resetSignedInUserIdForTests();
  useChatInput.setState({ drafts: {}, draftsOwnerId: null, chatInputValue: '', draftRecoveryError: null });
});

describe('useChatInput draft ownership', () => {
  it('records the signed-in user as the owner of a saved draft', () => {
    setSignedInUserId('user-a');
    useChatInput.getState().setDraft('s1', 'hello');

    expect(persistedDrafts()).toEqual({ drafts: { s1: 'hello' }, draftsOwnerId: 'user-a' });
  });

  it('gives the same user their drafts back after an expired session', async () => {
    setSignedInUserId('user-a');
    useChatInput.getState().setDraft(NEW_NOTEBOOK_DRAFT_KEY, 'unsent');

    await clearClientCaches({ sessionExpired: true });
    resetSignedInUserIdForTests();
    setSignedInUserId('user-a');

    expect(useChatInput.getState().getDraft(NEW_NOTEBOOK_DRAFT_KEY)).toBe('unsent');
  });

  it('drops the drafts when a different user signs in after an expired session', async () => {
    setSignedInUserId('user-a');
    useChatInput.getState().setDraft(NEW_NOTEBOOK_DRAFT_KEY, 'unsent');

    await clearClientCaches({ sessionExpired: true });
    setSignedInUserId('user-b');

    expect(useChatInput.getState().getDraft(NEW_NOTEBOOK_DRAFT_KEY)).toBe('');
    expect(persistedDrafts()).toEqual({ drafts: {}, draftsOwnerId: 'user-b' });
  });

  it('wipes the drafts on an explicit sign-out even for the same user', async () => {
    setSignedInUserId('user-a');
    useChatInput.getState().setDraft(NEW_NOTEBOOK_DRAFT_KEY, 'unsent');

    await clearClientCaches();
    resetSignedInUserIdForTests();
    setSignedInUserId('user-a');

    expect(useChatInput.getState().getDraft(NEW_NOTEBOOK_DRAFT_KEY)).toBe('');
  });

  it('preserves drafts saved without an owner without assigning them to the next user', () => {
    useChatInput.setState({ drafts: { [NEW_NOTEBOOK_DRAFT_KEY]: 'legacy' }, draftsOwnerId: null });

    setSignedInUserId('user-a');

    expect(useChatInput.getState().getDraft(NEW_NOTEBOOK_DRAFT_KEY)).toBe('');
    expect(useChatInput.getState().drafts).toEqual({});
    expect(quarantinedDrafts()).toContainEqual({ [NEW_NOTEBOOK_DRAFT_KEY]: 'legacy' });
  });

  it('does not restore the new-notebook draft for anyone but its owner', () => {
    setSignedInUserId('user-b');
    useChatInput.setState({ drafts: { [NEW_NOTEBOOK_DRAFT_KEY]: 'theirs' }, draftsOwnerId: 'user-a' });

    expect(useChatInput.getState().getDraft(NEW_NOTEBOOK_DRAFT_KEY)).toBe('');
  });
});

const snapshotSchema = z.object({ state: z.object({ drafts: z.record(z.string(), z.string()) }) });
function quarantinedDrafts() {
  return Object.keys(localStorage)
    .filter(key => key.startsWith(LEGACY_DRAFT_QUARANTINE_PREFIX))
    .map(key => snapshotSchema.parse(JSON.parse(localStorage.getItem(key) ?? 'null')).state.drafts);
}

describe('legacy draft recovery durability', () => {
  it('hydrates the real old storage format and preserves its raw snapshot before a new owner writes', async () => {
    const raw = JSON.stringify({ state: { drafts: { old: 'a legacy draft' } }, version: 0 });
    localStorage.setItem('chat-input-drafts', raw);
    await useChatInput.persist.rehydrate();
    setSignedInUserId('user-a');
    const archives = Object.keys(localStorage).filter(key => key.startsWith(LEGACY_DRAFT_QUARANTINE_PREFIX));
    expect(archives.map(key => localStorage.getItem(key))).toContain(raw);
    expect(useChatInput.getState().getDraft('old')).toBe('');
    useChatInput.getState().setDraft('new', 'new account work');
    expect(useChatInput.getState().getDraft('new')).toBe('new account work');
    await clearClientCaches();
    setSignedInUserId('user-b');
    expect(quarantinedDrafts()).toContainEqual({ old: 'a legacy draft' });
    expect(useChatInput.getState().getDraft('old')).toBe('');
  });

  it('keeps distinct unknown snapshots and deduplicates a repeated preservation', () => {
    for (const text of ['first unknown draft', 'second unknown draft', 'first unknown draft']) {
      useChatInput.setState({ drafts: { old: text }, draftsOwnerId: null });
      expect(useChatInput.getState().claimDrafts('user-a')).toBe(true);
    }
    expect(quarantinedDrafts()).toEqual([{ old: 'first unknown draft' }, { old: 'second unknown draft' }]);
  });

  it('refuses replacement on preservation failure, retains the original through logout, and permits a safe retry', async () => {
    useChatInput.setState({ drafts: { old: 'must survive' }, draftsOwnerId: null });
    const original = Storage.prototype.setItem;
    const failure = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith(LEGACY_DRAFT_QUARANTINE_PREFIX)) throw new DOMException('Storage full', 'QuotaExceededError');
      return original.call(this, key, value);
    });
    try {
      setSignedInUserId('user-a');
      useChatInput.getState().setDraft('new', 'must not overwrite the unknown payload');
      useChatInput.getState().clearDraft('old');
      expect(useChatInput.getState().drafts).toEqual({ old: 'must survive' });
      expect(useChatInput.getState().draftsOwnerId).toBeNull();
      expect(useChatInput.getState().draftRecoveryError).toBeTruthy();
      expect(useChatInput.getState().getDraft('old')).toBe('');
      await clearClientCaches();
      expect(persistedDrafts().drafts).toEqual({ old: 'must survive' });
    } finally {
      failure.mockRestore();
    }
    expect(useChatInput.getState().claimDrafts('user-a')).toBe(true);
    expect(useChatInput.getState().draftRecoveryError).toBeNull();
    expect(quarantinedDrafts()).toContainEqual({ old: 'must survive' });
    expect(useChatInput.getState().getDraft('old')).toBe('');
    useChatInput.getState().setDraft('new', 'safe new draft');
    expect(useChatInput.getState().getDraft('new')).toBe('safe new draft');
  });
});

describe('raw draft persistence boundary', () => {
  const opaqueRecords = [
    'not-json: unsent work',
    JSON.stringify({ state: { drafts: null }, future: { unsent: 'opaque' } }),
    JSON.stringify({ state: { drafts: { old: 42 }, draftsOwnerId: null } }),
    JSON.stringify({ state: { drafts: {}, draftsOwnerId: null, futureDraft: 'must survive' }, version: 0 }),
    JSON.stringify({ state: { drafts: { old: 'future wire' } }, version: 99 }),
  ];

  it.each(opaqueRecords)('preserves opaque raw bytes before hydration or a transient write: %s', async raw => {
    localStorage.setItem('chat-input-drafts', raw);
    await useChatInput.persist.rehydrate();
    expect(useChatInput.getState().drafts).toEqual({});
    useChatInput.getState().setChatInputValue('transient composer text');
    const archives = Object.keys(localStorage).filter(key => key.startsWith(LEGACY_DRAFT_QUARANTINE_PREFIX));
    expect(archives.map(key => localStorage.getItem(key))).toContain(raw);
    setSignedInUserId('user-a');
    useChatInput.getState().setDraft('new', 'new owned work');
    expect(useChatInput.getState().getDraft('new')).toBe('new owned work');
    expect(useChatInput.getState().getDraft('old')).toBe('');
    await clearClientCaches();
    setSignedInUserId('user-b');
    expect(archives.map(key => localStorage.getItem(key))).toContain(raw);
    expect(useChatInput.getState().getDraft('new')).toBe('');
  });

  it.each(opaqueRecords)(
    'keeps raw bytes exact when archiving fails, including error writes and logout: %s',
    async raw => {
      localStorage.setItem('chat-input-drafts', raw);
      const original = Storage.prototype.setItem;
      const failure = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
        if (key.startsWith(LEGACY_DRAFT_QUARANTINE_PREFIX))
          throw new DOMException('Storage full', 'QuotaExceededError');
        return original.call(this, key, value);
      });
      try {
        await useChatInput.persist.rehydrate();
        useChatInput.getState().setChatInputValue('must not replace raw');
        setSignedInUserId('user-a');
        expect(useChatInput.getState().draftRecoveryError).toBeTruthy();
        expect(useChatInput.getState().claimDrafts('user-a')).toBe(false);
        useChatInput.getState().setDraft('new', 'blocked');
        useChatInput.persist.clearStorage();
        await clearClientCaches();
        expect(localStorage.getItem('chat-input-drafts')).toBe(raw);
        expect(useChatInput.getState().draftsOwnerId).toBeNull();
      } finally {
        failure.mockRestore();
      }
      expect(useChatInput.getState().claimDrafts('user-a')).toBe(true);
      expect(useChatInput.getState().draftRecoveryError).toBeNull();
      const archives = Object.keys(localStorage).filter(key => key.startsWith(LEGACY_DRAFT_QUARANTINE_PREFIX));
      expect(archives.map(key => localStorage.getItem(key))).toContain(raw);
      useChatInput.getState().setDraft('new', 'safe after durable recovery');
      expect(useChatInput.getState().getDraft('new')).toBe('safe after durable recovery');
    }
  );
});

it('rehydrating an ownerless map cannot inherit the current account owner', async () => {
  setSignedInUserId('user-a');
  useChatInput.getState().setDraft('current', 'owned by A');
  const raw = JSON.stringify({ state: { drafts: { old: 'unknown earlier work' } }, version: 0 });
  localStorage.setItem('chat-input-drafts', raw);
  await useChatInput.persist.rehydrate();
  expect(useChatInput.getState().draftsOwnerId).toBeNull();
  expect(useChatInput.getState().getDraft('old')).toBe('');
  expect(useChatInput.getState().claimDrafts('user-a')).toBe(true);
  expect(useChatInput.getState().getDraft('old')).toBe('');
  const archives = Object.keys(localStorage).filter(key => key.startsWith(LEGACY_DRAFT_QUARANTINE_PREFIX));
  expect(archives.map(key => localStorage.getItem(key))).toContain(raw);
});
