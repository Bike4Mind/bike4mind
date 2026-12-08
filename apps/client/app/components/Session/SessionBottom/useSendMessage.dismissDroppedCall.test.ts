import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// Source-level like the sibling useSendMessage.*.test.ts files: the hook consumes ~15 providers.
describe('useSendMessage - dropped voice call', () => {
  const source = readFileSync(resolve(__dirname, 'useSendMessage.ts'), 'utf8');

  it('clears the dropped-call notice once a send has passed validation, on every send path', () => {
    const body = source.slice(source.indexOf('const runSendClick = async'));
    const lastRefusal = body.indexOf("resolvedSystemContext.kind === 'tooLong'");
    const dismiss = body.indexOf('useConversationalVoiceStore.getState().dismissDropped();');
    expect(lastRefusal).toBeGreaterThan(-1);
    expect(dismiss).toBeGreaterThan(lastRefusal);
    expect(dismiss).toBeLessThan(body.indexOf('hostCreateSession(prompt)'));
  });
});
