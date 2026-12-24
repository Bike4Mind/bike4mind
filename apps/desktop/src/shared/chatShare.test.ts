import { describe, expect, it } from 'vitest';
import { chatShareKind, parseShareRecipients, showsHeaderShare } from './chatShare';

const web = { kind: 'b4m-web' as const };
const copy = { kind: 'b4m-web' as const, forkedAt: '2026-12-01T00:00:00Z' };
const claudeCode = { kind: 'claude-code' as const };

describe('chat sharing', () => {
  it('tells a web chat, a copy of one and a chat on this computer apart', () => {
    expect(chatShareKind(web)).toBe('web');
    expect(chatShareKind(copy)).toBe('copy');
    expect(chatShareKind(claudeCode)).toBe('local');
    expect(chatShareKind(undefined)).toBe('local');
  });

  it('shows the header button for web chats and their copies on a Desktop host only', () => {
    expect(showsHeaderShare(true, web)).toBe(true);
    expect(showsHeaderShare(true, copy)).toBe(true);
    expect(showsHeaderShare(true, claudeCode)).toBe(false);
    expect(showsHeaderShare(true, undefined)).toBe(false);
    expect(showsHeaderShare(false, web)).toBe(false);
  });

  it('splits recipients on commas, semicolons and line breaks, once each, keeping spaces inside a name', () => {
    expect(parseShareRecipients(' sam@example.com, lee;lee\n kim ,, Jane Doe')).toEqual([
      'sam@example.com',
      'lee',
      'kim',
      'Jane Doe',
    ]);
    expect(parseShareRecipients(' , ')).toEqual([]);
  });
});
