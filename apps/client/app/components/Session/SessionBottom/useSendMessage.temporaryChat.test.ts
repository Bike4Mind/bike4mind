import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// Source-level, like useSendMessage.hostCreate.test.ts: the hook needs ~15 providers to render.
describe('useSendMessage - Temporary chat switch', () => {
  const source = readFileSync(resolve(__dirname, 'useSendMessage.ts'), 'utf8');

  it('reads the switch only for the send that creates the session', () => {
    expect(source).toMatch(
      /const retentionMode: SessionRetentionMode \| undefined =\s*newSessionTmpId && useTemporaryChat\.getState\(\)\.enabled \? 'temporary' : undefined;/
    );
  });

  it('resets the switch after the tool-refusal early return, so a refused send keeps it', () => {
    const refusedIdx = source.indexOf('if (refused) {');
    const resetIdx = source.indexOf('if (newSessionTmpId) useTemporaryChat.getState().reset();');
    expect(refusedIdx).toBeGreaterThan(-1);
    expect(resetIdx).toBeGreaterThan(refusedIdx);
  });

  it('forwards the choice to the agent-dispatch create and restores it when that create fails', () => {
    expect(source).toMatch(/generateNewSession\([\s\S]{0,300}\{ retentionMode \}\s*\)/);
    const catchStart = source.indexOf("console.error('Orchestration dispatch failed:', error);");
    expect(catchStart).toBeGreaterThan(-1);
    // Walk braces from the catch body to its closing brace, so restore() must sit inside the catch.
    let depth = 1;
    let end = catchStart;
    while (depth > 0 && end < source.length) {
      const ch = source[end++];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
    }
    const catchBody = source.slice(catchStart, end);
    expect(catchBody).toContain('if (retentionMode) useTemporaryChat.getState().restore();');
  });
});
