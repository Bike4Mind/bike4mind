import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@shared/chat';
import { COMPACT_INSTRUCTION, renderForSummary } from './compaction';

const message = (id: string, content: string): ChatMessage => ({ id, role: 'user', content, createdAt: '' });

describe('renderForSummary', () => {
  const messages = [
    message('a', `FIRST${'x'.repeat(3000)}`),
    ...Array.from({ length: 20 }, (_, index) => message(`m${index}`, 'y'.repeat(3000))),
    message('z', `LAST${'x'.repeat(3000)}`),
  ];

  it('keeps a conversation under the limit whole', () => {
    const text = renderForSummary(messages);
    expect(text).not.toContain('omitted for length');
    expect(text).toContain('FIRST');
    expect(text).toContain('LAST');
  });

  it('drops the middle to fit a smaller limit, keeping both ends', () => {
    const text = renderForSummary(messages, 10_000);
    expect(text).toContain('omitted for length');
    expect(text.startsWith('--- User ---\nFIRST')).toBe(true);
    expect(text).toContain('LAST');
    expect(text.length).toBeLessThan(10_100);
  });

  it('passes a previous summary whole and labelled, however long, ahead of any elision', () => {
    const handoff: ChatMessage = {
      ...message('b', `OPENING${'h'.repeat(6000)}OPEN ITEMS AT THE END`),
      system: true,
      boundary: { kind: 'compact' },
    };
    const text = renderForSummary([handoff, ...messages], 20_000);
    expect(text.startsWith('--- Previous handoff note')).toBe(true);
    expect(text).toContain('OPEN ITEMS AT THE END');
    expect(text).not.toContain('--- App ---');
    expect(text).toContain('omitted for length');
    expect(text).toContain('LAST');
    expect(text.length).toBeLessThan(20_100);
  });

  it('renders a cleared marker like any other message', () => {
    const cleared: ChatMessage = { ...message('c', ''), system: true, boundary: { kind: 'clear' } };
    expect(renderForSummary([cleared, message('d', 'after')]).startsWith('--- App ---')).toBe(true);
  });
});

describe('COMPACT_INSTRUCTION', () => {
  it('tells the summariser to carry a previous handoff forward', () => {
    expect(COMPACT_INSTRUCTION).toContain('previous handoff note');
    expect(COMPACT_INSTRUCTION).toContain('standing instructions');
  });
});
