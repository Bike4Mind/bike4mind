import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

/**
 * Wiring guard for the Smart-mode tool memory (smartToolMemory.ts). A send on /new creates its
 * session optimistically, so the first turn's tools must be remembered under that optimistic id,
 * not under a stale currentSession (or no id at all), for the second turn to carry them.
 * useSessionCacheMigration then moves them to the real id.
 *
 * Source-level assertions, matching the sibling useSendMessage.skipAutoOffers.test.ts: the hook
 * pulls in ~15 providers, so a full render adds little over locking these invariants.
 */
describe('useSendMessage - Smart-mode tool memory keys a new chat by its optimistic id', () => {
  const source = readFileSync(resolve(__dirname, 'useSendMessage.ts'), 'utf8');

  it('mints the optimistic id before resolving tools', () => {
    const mintIdx = source.indexOf('const newSessionTmpId =');
    expect(mintIdx).toBeGreaterThan(-1);
    expect(mintIdx).toBeLessThan(source.indexOf('resolveTools({'));
  });

  it('passes the optimistic id to resolveTools ahead of the current session', () => {
    const callIdx = source.indexOf('resolveTools({');
    const callSite = source.slice(callIdx, source.indexOf('});', callIdx));
    expect(callSite).toMatch(/sessionId: newSessionTmpId \?\? sessionToSend\?\.id/);
  });

  it('pre-navigates with that same optimistic id', () => {
    expect(source).toMatch(/if \(newSessionTmpId\) \{\s*isNewSession = true;\s*const tmpId = newSessionTmpId;/);
    expect(source.match(/createOptimisticSessionId\(\)/g)).toHaveLength(1);
  });

  it('moves the memory when the agent path mints the real session itself', () => {
    expect(source).toMatch(/useSmartToolMemory\.getState\(\)\.migrate\(optimisticTmpId, realSession\.id\)/);
  });
});
