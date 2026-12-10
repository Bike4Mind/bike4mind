import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(join(__dirname, '..', '..', 'renderer', 'src', 'chat', file), 'utf8');

/**
 * Only a send where the person typed the text and pressed send passes `typedText`: the composer, the draft's
 * first turn, and the two message boxes. App-written prompts (create pull request, a directed production
 * turn) and the local-copy replay must not.
 */
describe('which sends carry typedText', () => {
  it('leaves the app-written sends without it', () => {
    const shell = read('ChatShell.tsx');
    expect(shell).toContain('conversation.send(createPullRequestPrompt(changes))');
    expect(shell).toContain('hostChat.sendMessage({ sessionId, text: prompt })');
    expect(read('useChat.ts')).toContain('hostChat.sendMessage({ sessionId: copyId, ...turn })');
  });

  it('passes it from the composer and the two message boxes', () => {
    expect(read('ChatShell.tsx')).toMatch(/typed\.trim\(\)\s*\);/);
    expect(read('MessageSessionDialog.tsx')).toContain('typedText: text.trim()');
    expect(read('orchestrator/AgentPeekDrawer.tsx')).toContain('typedText: text.trim()');
  });
});
