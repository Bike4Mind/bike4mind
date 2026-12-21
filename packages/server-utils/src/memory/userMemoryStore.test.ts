import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  ledgerStore: { name: 'ledger' },
  mementoStore: { name: 'mementos' },
  createLedger: vi.fn(),
  createMementos: vi.fn(),
  merge: vi.fn(),
}));

vi.mock('@bike4mind/database/models/ai/MemoryLedgerEventModel', () => ({ memoryLedgerRepository: {} }));
vi.mock('@bike4mind/database/models/ai/MemoryPrincipalKeyModel', () => ({ memoryPrincipalKeyRepository: {} }));
vi.mock('@bike4mind/database/models/content/MementoModel', () => ({ mementoRepository: {} }));
vi.mock('./factCipher', () => ({ createKeyProvider: vi.fn(() => ({})) }));
vi.mock('./ledgerMemoryStore', () => ({ createLedgerMemoryStore: h.createLedger }));
vi.mock('./userMementoMemoryStore', () => ({ createUserMementoMemoryStore: h.createMementos }));
vi.mock('@bike4mind/memory', () => ({ mergeStores: h.merge }));

import { createUserMemoryStore } from './userMemoryStore';

describe('createUserMemoryStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.createLedger.mockReturnValue(h.ledgerStore);
    h.createMementos.mockReturnValue(h.mementoStore);
    h.merge.mockImplementation((stores: unknown[]) => ({ merged: stores }));
  });

  it('merges the ledger with the mementos by default', () => {
    expect(createUserMemoryStore('u1')).toEqual({ merged: [h.ledgerStore, h.mementoStore] });
    expect(h.createLedger).toHaveBeenCalledWith(expect.objectContaining({ ownerUserId: 'u1' }));
    expect(h.createMementos).toHaveBeenCalledWith(expect.objectContaining({ ownerUserId: 'u1' }));
  });

  it('reads the mementos alone when the ledger is left out', () => {
    expect(createUserMemoryStore('u1', { ledger: false })).toBe(h.mementoStore);
    expect(h.createLedger).not.toHaveBeenCalled();
    expect(h.merge).not.toHaveBeenCalled();
  });
});
