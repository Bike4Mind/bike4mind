import type { ChatMessage, ChatSession } from '@shared/chat';
import { describe, expect, it } from 'vitest';
import { createLastSeenTranscripts, type LastSeenTranscript } from './lastSeenTranscripts';

const transcript = (id: string, hostId = 'devbox'): LastSeenTranscript => ({
  hostId,
  session: { id, title: id, messages: [] } as unknown as ChatSession,
  messages: [{ id: `${id}-m`, role: 'user', content: id, createdAt: '' } as unknown as ChatMessage],
});

describe('last-seen transcripts', () => {
  it('recalls the latest copy of a session, and nothing for one never shown', () => {
    const memory = createLastSeenTranscripts();
    memory.remember(transcript('a'));
    const newer = { ...transcript('a'), messages: [] };
    memory.remember(newer);
    expect(memory.recall('a')).toBe(newer);
    expect(memory.recall('b')).toBeNull();
  });

  it('drops the least recently shown session past its limit', () => {
    const memory = createLastSeenTranscripts(2);
    memory.remember(transcript('a'));
    memory.remember(transcript('b'));
    memory.remember(transcript('a'));
    memory.remember(transcript('c'));
    expect(memory.recall('b')).toBeNull();
    expect(memory.recall('a')).not.toBeNull();
    expect(memory.recall('c')).not.toBeNull();
  });

  it('forgets every session of a removed host and keeps the others', () => {
    const memory = createLastSeenTranscripts();
    memory.remember(transcript('a', 'devbox'));
    memory.remember(transcript('b', 'other'));
    memory.forgetHost('devbox');
    expect(memory.recall('a')).toBeNull();
    expect(memory.recall('b')).not.toBeNull();
  });
});
