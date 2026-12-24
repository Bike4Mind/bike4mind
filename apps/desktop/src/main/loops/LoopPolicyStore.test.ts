import { describe, expect, it } from 'vitest';
import type { PrivateFile } from '../privateFile';
import { LoopPolicyStore } from './LoopPolicyStore';

function memoryFile(): PrivateFile & { text: string | null } {
  const file = {
    text: null as string | null,
    read: async () => file.text,
    write: async (contents: string) => void (file.text = contents),
  };
  return file;
}

const policy = { loopId: 'l1', loopName: 'Docs', approvalMode: 'auto' as const, directory: '/repo', approvedAt: 'now' };

describe('LoopPolicyStore', () => {
  it('keeps policies per environment across a reload, until revoked', async () => {
    const file = memoryFile();
    await new LoopPolicyStore(file).approve('hosted', policy);
    const reloaded = new LoopPolicyStore(file);
    expect(await reloaded.policy('hosted', 'l1')).toEqual(policy);
    expect(await reloaded.policy('local', 'l1')).toBeNull();
    await reloaded.revoke('hosted', 'l1');
    expect(await new LoopPolicyStore(file).policies('hosted')).toEqual([]);
  });

  it('records the first claim, and withdraws the approval when a recorded stage differs', async () => {
    const file = memoryFile();
    const store = new LoopPolicyStore(file);
    await store.approve('hosted', policy);
    expect(await store.matchesApproval('hosted', 'l1', 'build', 'a')).toBe(true);
    const reloaded = new LoopPolicyStore(file);
    expect(await reloaded.matchesApproval('hosted', 'l1', 'build', 'a')).toBe(true);
    expect(await reloaded.matchesApproval('hosted', 'l1', 'build', 'changed')).toBe(false);
    expect(await reloaded.policies('hosted')).toEqual([]);
    expect(await reloaded.matchesApproval('hosted', 'l1', 'build', 'a')).toBe(false);
    await reloaded.approve('hosted', policy);
    expect(await reloaded.matchesApproval('hosted', 'l1', 'build', 'changed')).toBe(true);
  });

  it('withdraws the approval at the first claim of a stage not seen under it', async () => {
    const store = new LoopPolicyStore(memoryFile());
    await store.approve('hosted', policy);
    expect(await store.matchesApproval('hosted', 'l1', 'build', 'a')).toBe(true);
    expect(await store.matchesApproval('hosted', 'l1', 'review', 'goal-edited')).toBe(false);
    expect(await store.policies('hosted')).toEqual([]);
  });

  it('after re-approval, trusts each stage as it was at its withdrawal, so stages do not ask in turn', async () => {
    const file = memoryFile();
    const store = new LoopPolicyStore(file);
    await store.approve('hosted', policy);
    expect(await store.matchesApproval('hosted', 'l1', 'build', 'a')).toBe(true);
    expect(await store.matchesApproval('hosted', 'l1', 'review', 'b')).toBe(false);
    await store.approve('hosted', policy);
    const reloaded = new LoopPolicyStore(file);
    expect(await reloaded.matchesApproval('hosted', 'l1', 'review', 'b')).toBe(true);
    expect(await reloaded.matchesApproval('hosted', 'l1', 'build', 'a')).toBe(true);
    expect(await reloaded.matchesApproval('hosted', 'l1', 'ship', 'c')).toBe(false);
    await reloaded.revoke('hosted', 'l1');
    await reloaded.approve('hosted', policy);
    expect(await reloaded.matchesApproval('hosted', 'l1', 'build', 'x')).toBe(true);
    expect(await reloaded.matchesApproval('hosted', 'l1', 'review', 'b')).toBe(false);
  });

  it('asks again for a loop approved before approvals were tied to what it runs', async () => {
    const file = memoryFile();
    file.text = JSON.stringify({ policies: { hosted: { l1: policy } } });
    const store = new LoopPolicyStore(file);
    expect(await store.policies('hosted')).toEqual([]);
    expect(await store.policy('hosted', 'l1')).toBeNull();
    expect(await store.matchesApproval('hosted', 'l1', 'build', 'a')).toBe(false);
  });

  it('defaults settings to off and merges patches', async () => {
    const store = new LoopPolicyStore(memoryFile());
    expect(await store.settings('hosted')).toEqual({ enabled: false, runOnBattery: false });
    await store.setSettings('hosted', { enabled: true });
    expect(await store.setSettings('hosted', { laneCap: 2 })).toEqual({
      enabled: true,
      runOnBattery: false,
      laneCap: 2,
    });
  });

  it('records, finishes and forgets runner worktrees', async () => {
    const store = new LoopPolicyStore(memoryFile());
    const worktree = {
      sessionId: 's1',
      directory: '/repo',
      path: '/w',
      branch: 'b4m/x',
      ticketId: 't',
      createdAt: 'then',
    };
    await store.recordWorktree(worktree);
    await store.finishWorktree('s1', 'later');
    expect(await store.worktrees()).toEqual([{ ...worktree, finishedAt: 'later' }]);
    await store.forgetWorktree('s1');
    expect(await store.worktrees()).toEqual([]);
  });

  it('recovers after a failed write: the caller sees the error, later writes go through', async () => {
    const file = memoryFile();
    const store = new LoopPolicyStore(file);
    const write = file.write;
    file.write = async () => {
      throw new Error('disk full');
    };
    await expect(store.approve('hosted', policy)).rejects.toThrow('disk full');
    file.write = write;
    await store.revoke('hosted', 'l1');
    expect(file.text).not.toBeNull();
  });

  it('treats a corrupt file as empty', async () => {
    const file = memoryFile();
    file.text = '{nope';
    expect(await new LoopPolicyStore(file).policies('hosted')).toEqual([]);
  });
});
