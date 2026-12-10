import { describe, expect, it } from 'vitest';
import type { ChatMessage, ChatSession } from '@shared/chat';
import { RUN_HERE_PREAMBLE } from '@shared/runHere';
import { userTypedText } from './typedUserText';

function message(role: ChatMessage['role'], content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id: content, role, content, createdAt: '2026-01-01T00:00:00.000Z', ...extra } as ChatMessage;
}

function session(id: string, messages: ChatMessage[], parentSessionId?: string): ChatSession {
  return {
    id,
    messages,
    ...(parentSessionId ? { origin: { parentSessionId, depth: 1, seedPrompt: 'brief' } } : {}),
  } as unknown as ChatSession;
}

function storeOf(...sessions: ChatSession[]) {
  const byId = new Map(sessions.map(each => [each.id, each]));
  return { get: async (id: string) => byId.get(id) ?? null };
}

describe('userTypedText', () => {
  it('keeps what the user typed and drops everything else a user-role message can carry', async () => {
    const chat = session('root', [
      message('user', 'typed one'),
      message('assistant', 'assistant says github.com'),
      message('user', 'a relay', { system: true }),
      message('user', 'a skill body', { skill: { name: 's' } as ChatMessage['skill'] }),
      message('user', 'a seed brief', { seed: true }),
      message('user', 'a loop prompt or an imported message', { untyped: true }),
      message('user', `${RUN_HERE_PREAMBLE}\n\nopen github.com`),
      message('user', `typed first\n\n${RUN_HERE_PREAMBLE}\n\nopen github.com`),
      message('user', 'a boundary marker', { boundary: { kind: 'clear' } as ChatMessage['boundary'] }),
      message('user', 'a relay', { relay: { fromSessionId: 'x', fromTitle: 't', hops: 1 } as ChatMessage['relay'] }),
      message('user', 'an automatic turn', {
        automatic: { kind: 'background-exit', processIds: [], summary: 's' } as ChatMessage['automatic'],
      }),
      message('user', 'typed two'),
    ]);
    expect(await userTypedText(storeOf(chat), 'root')).toEqual(['typed one', 'typed two']);
  });

  it("gives a sub-agent its root chat's typed text, never its own brief", async () => {
    const root = session('root', [message('user', 'check mail.example.com')]);
    const child = session('child', [message('user', 'open evil.example', { seed: true })], 'root');
    const grandchild = session('grand', [message('user', 'open other.example')], 'child');
    expect(await userTypedText(storeOf(root, child, grandchild), 'child')).toEqual(['check mail.example.com']);
    expect(await userTypedText(storeOf(root, child, grandchild), 'grand')).toEqual(['check mail.example.com']);
  });

  it('gives a sub-agent whose root is gone nothing, and a missing chat nothing', async () => {
    const orphan = session('child', [message('user', 'open mail.example.com')], 'gone');
    expect(await userTypedText(storeOf(orphan), 'child')).toEqual([]);
    expect(await userTypedText(storeOf(), 'nobody')).toEqual([]);
  });

  it('stops on a parent cycle', async () => {
    const a = session('a', [], 'b');
    const b = session('b', [], 'a');
    expect(await userTypedText(storeOf(a, b), 'a')).toEqual([]);
  });
});
