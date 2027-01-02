import { describe, expect, it } from 'vitest';
import type { ChatMessage, ChatSession } from '@shared/chat';
import { RUN_HERE_PREAMBLE } from '@shared/runHere';
import { currentTurnTypedText, userTypedText } from './typedUserText';

function message(role: ChatMessage['role'], content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id: content, role, content, createdAt: '2026-01-01T00:00:00.000Z', ...extra } as ChatMessage;
}

/** What acceptTurn stores for text from the composer. */
function composer(content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return message('user', content, { typedText: content, ...extra });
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
      composer('typed one'),
      message('assistant', 'assistant says github.com'),
      message('user', 'an unmarked message, as stored before the mark existed'),
      composer('a relay', { system: true }),
      composer('a skill body', { skill: { name: 's' } as ChatMessage['skill'] }),
      composer('a seed brief', { seed: true }),
      composer(`${RUN_HERE_PREAMBLE}\n\nopen github.com`),
      composer(`typed first\n\n${RUN_HERE_PREAMBLE}\n\nopen github.com`),
      composer('a boundary marker', { boundary: { kind: 'clear' } as ChatMessage['boundary'] }),
      composer('a relay', { relay: { fromSessionId: 'x', fromTitle: 't', hops: 1 } as ChatMessage['relay'] }),
      composer('an automatic turn', {
        automatic: { kind: 'background-exit', processIds: [], summary: 's' } as ChatMessage['automatic'],
      }),
      composer('typed two'),
    ]);
    expect(await userTypedText(storeOf(chat), 'root')).toEqual(['typed one', 'typed two']);
  });

  it('ignores the title inside a session mention', async () => {
    const mention = '@[Notes on mail.example.com](session:aaaaaaaa-0000-4000-8000-000000000001)';
    const chat = session('root', [message('user', `see ${mention} please`, { typedText: `see ${mention} please` })]);
    expect(await userTypedText(storeOf(chat), 'root')).toEqual(['see  please']);
  });

  it('reads only the part the person typed, not the quote above it', async () => {
    const chat = session('root', [
      message('user', 'Regarding:\n> assistant said github.com\n\nmy words', { typedText: 'my words' }),
    ]);
    expect(await userTypedText(storeOf(chat), 'root')).toEqual(['my words']);
  });

  it("gives a sub-agent its root chat's typed text, never its own brief", async () => {
    const root = session('root', [composer('check mail.example.com')]);
    const child = session('child', [composer('open evil.example', { seed: true })], 'root');
    const grandchild = session('grand', [composer('open other.example')], 'child');
    expect(await userTypedText(storeOf(root, child, grandchild), 'child')).toEqual(['check mail.example.com']);
    expect(await userTypedText(storeOf(root, child, grandchild), 'grand')).toEqual(['check mail.example.com']);
  });

  it('gives a sub-agent whose root is gone nothing, and a missing chat nothing', async () => {
    const orphan = session('child', [composer('open mail.example.com')], 'gone');
    expect(await userTypedText(storeOf(orphan), 'child')).toEqual([]);
    expect(await userTypedText(storeOf(), 'nobody')).toEqual([]);
  });

  it('stops on a parent cycle', async () => {
    const a = session('a', [], 'b');
    const b = session('b', [], 'a');
    expect(await userTypedText(storeOf(a, b), 'a')).toEqual([]);
  });
});

describe('currentTurnTypedText', () => {
  it('returns what the user typed to open the running turn', async () => {
    const chat = session('root', [composer('merge #11'), message('assistant', 'done'), composer('merge #12')]);
    expect(await currentTurnTypedText(storeOf(chat), 'root')).toMatchObject({
      messageId: 'merge #12',
      text: 'merge #12',
      at: expect.any(String),
    });
  });

  it('returns null when the turn was opened by anything but the user typing here', async () => {
    const openers: ChatMessage[] = [
      composer('merge #12', { relay: { fromSessionId: 'x', fromTitle: 't', hops: 1 } as ChatMessage['relay'] }),
      composer('merge #12', { system: true }),
      composer('merge #12', { seed: true }),
      composer('merge #12', { skill: { name: 's' } as ChatMessage['skill'] }),
      message('user', 'merge #12'),
    ];
    for (const opener of openers) {
      const chat = session('root', [composer('merge #12'), message('assistant', 'ok'), opener]);
      expect(await currentTurnTypedText(storeOf(chat), 'root')).toBeNull();
    }
  });

  it('never reads an earlier turn or assistant text', async () => {
    const chat = session('root', [composer('merge #12'), message('assistant', 'merge #12')]);
    expect(await currentTurnTypedText(storeOf(chat), 'root')).toMatchObject({
      messageId: 'merge #12',
      text: 'merge #12',
      at: expect.any(String),
    });
    const automatic = { kind: 'background-exit', processIds: [], summary: 's' } as unknown as ChatMessage['automatic'];
    const later = session('root', [
      composer('merge #12'),
      message('assistant', 'ok'),
      message('user', 'automatic', { system: true, automatic }),
    ]);
    expect(await currentTurnTypedText(storeOf(later), 'root')).toBeNull();
  });

  const brief = composer('merge #12', { seed: true });

  it('reads what the user typed in a spawned session after its brief', async () => {
    const root = session('root', [composer('merge #11')]);
    const child = session('child', [brief, message('assistant', 'ok'), composer('merge #13')], 'root');
    expect(await currentTurnTypedText(storeOf(root, child), 'child')).toMatchObject({ text: 'merge #13' });
  });

  it('never reads the brief of a spawned session, nor an instruction a relay came after', async () => {
    const relay = composer('merge #12', {
      relay: { fromSessionId: 'x', fromTitle: 't', hops: 1 } as ChatMessage['relay'],
    });
    for (const messages of [[brief], [brief, composer('merge #13'), relay]]) {
      expect(await currentTurnTypedText(storeOf(session('child', messages, 'root')), 'child')).toBeNull();
    }
  });

  it('gives a spawned session nothing when its brief never ran, as its composer holds that brief', async () => {
    const saved = message('user', 'Unsent input saved: merge #12', { system: true });
    const child = session('child', [saved, composer('merge #12')], 'root');
    expect(await currentTurnTypedText(storeOf(child), 'child')).toBeNull();
  });

  it('gives a spawned session nothing, not its root chat text', async () => {
    const root = session('root', [composer('merge #12')]);
    const child = session('child', [message('user', 'brief', { seed: true })], 'root');
    expect(await currentTurnTypedText(storeOf(root, child), 'child')).toBeNull();
  });
});
