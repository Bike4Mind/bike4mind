import { describe, expect, it } from 'vitest';
import { ApprovalGate, signingGrantKey } from './ApprovalGate';
import { type ChatAllowanceStore, type StoredChatAllowances, storedChatAllowancesSchema } from './chatAllowances';

function memoryStore(): ChatAllowanceStore & { records: Map<string, unknown> } {
  const records = new Map<string, unknown>();
  return {
    records,
    loadChatAllowances: async id => records.get(id) ?? null,
    saveChatAllowances: async (id, allowances: StoredChatAllowances) => void records.set(id, allowances),
    deleteChatAllowances: async id => void records.delete(id),
  };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 10));

describe('ApprovalGate signing grant', () => {
  it('covers only the root and session it was given for, not a child session', async () => {
    const gate = new ApprovalGate();
    gate.grantSigning('a', '/repo');
    gate.setParent('child', 'a');
    expect(gate.signingGranted('a', '/repo')).toBe(true);
    expect(gate.signingGranted('a', '/other')).toBe(false);
    expect(gate.signingGranted('b', '/repo')).toBe(false);
    expect(gate.signingGranted('child', '/repo')).toBe(false);
  });

  it('is kept across a restart and revoked by its key', async () => {
    const store = memoryStore();
    const first = new ApprovalGate(undefined, store);
    await first.ready('a');
    first.grantSigning('a', '/repo');
    await settle();
    expect((store.records.get('a') as StoredChatAllowances).signing).toEqual(['/repo']);

    const second = new ApprovalGate(undefined, store);
    await second.ready('a');
    expect(second.signingGranted('a', '/repo')).toBe(true);
    expect(second.revoke('a', signingGrantKey('/repo'))).toBe(true);
    expect(second.signingGranted('a', '/repo')).toBe(false);
    await settle();
    expect(store.records.has('a')).toBe(false);
  });

  it('is dropped with the conversation', async () => {
    const gate = new ApprovalGate(undefined, memoryStore());
    await gate.ready('a');
    gate.grantSigning('a', '/repo');
    await gate.forgetSession('a');
    expect(gate.signingGranted('a', '/repo')).toBe(false);
  });

  it('reads a record from before the grant existed, and refuses a relative root', () => {
    expect(storedChatAllowancesSchema.safeParse({ version: 1, answers: [], shell: [] }).success).toBe(true);
    expect(
      storedChatAllowancesSchema.safeParse({ version: 1, answers: [], shell: [], signing: ['repo'] }).success
    ).toBe(false);
  });
});
