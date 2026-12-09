import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@shared/chat';
import {
  COMPACT_INSTRUCTION,
  carriedUserMessages,
  frameUserMessages,
  renderForSummary,
  sanitizeSummary,
  TRANSCRIPT_CHARS,
  TRUNCATION_NOTE,
  transcriptCharsFor,
  verbatimTailLength,
} from './compaction';
import { estimateTextTokens } from '@shared/contextLimit';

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

describe('verbatimTailLength', () => {
  const reply = (id: string, content: string): ChatMessage => ({ id, role: 'assistant', content, createdAt: '' });
  const turns = [
    message('u1', 'first'),
    reply('a1', 'one'),
    message('u2', 'second'),
    reply('a2', 'two'),
    message('u3', 'third'),
    reply('a3', 'three'),
  ];

  it('keeps the last two user turns with their replies', () => {
    expect(verbatimTailLength(turns, 400_000)).toBe(4);
  });

  it('keeps fewer turns, or none, when they do not fit the budget', () => {
    // 15% of a 400k limit is 60k tokens; a turn of ~75k cannot go across.
    const heavy = [...turns.slice(0, 4), message('u3', 'x'.repeat(300_000)), reply('a3', 'three')];
    expect(verbatimTailLength(heavy, 400_000)).toBe(0);
    // 15% of 100k is 15k tokens: the ~10k last turn fits, the ~5k one before it no longer does.
    const uneven = [...turns.slice(0, 4), message('u3', 'x'.repeat(20_000)), reply('a3', 'three')];
    expect(verbatimTailLength([...uneven, message('u4', 'y'.repeat(40_000)), reply('a4', 'four')], 100_000)).toBe(2);
  });

  it('always leaves something after the last marker to summarise', () => {
    expect(verbatimTailLength(turns.slice(0, 2), 400_000)).toBe(0);
    const marker: ChatMessage = { ...message('m', 'summary'), system: true, boundary: { kind: 'compact' } };
    expect(verbatimTailLength([...turns, marker, message('u4', 'four'), reply('a4', 'four')], 400_000)).toBe(0);
  });

  it('never keeps turns from before the last marker', () => {
    const marker: ChatMessage = { ...message('m', 'summary'), system: true, boundary: { kind: 'compact' } };
    const after = [marker, message('u4', 'four'), reply('a4', 'four'), message('u5', 'five'), reply('a5', 'five')];
    expect(verbatimTailLength([...turns, ...after], 400_000)).toBe(2);
  });
});

describe('carriedUserMessages', () => {
  it('carries what the previous marker carried, then what the user typed, in order', () => {
    const summarised: ChatMessage[] = [
      message('u1', '  address every finding, blockers included  '),
      {
        ...message('r', 'a relayed report'),
        system: true,
        relay: { fromSessionId: 'other', fromTitle: 'Other', hops: 1 },
      },
      { ...message('s', 'the expanded skill body'), skill: { name: 'review', args: '#12', source: 'global' } },
    ];
    expect(carriedUserMessages(['the original brief'], summarised, 400_000)).toEqual([
      'the original brief',
      'address every finding, blockers included',
      '/review #12',
    ]);
  });

  it('keeps the earliest and the newest when over budget, saying what was dropped', () => {
    const many = Array.from({ length: 20 }, (_, index) => message(`u${index}`, `${index}:${'z'.repeat(5000)}`));
    const carried = carriedUserMessages(undefined, many, 400_000);
    expect(carried[0]!.startsWith('0:')).toBe(true);
    expect(carried[1]!.startsWith('1:')).toBe(true);
    expect(carried[2]).toMatch(/^\[\d+ earlier messages omitted for length\]$/);
    expect(carried.at(-1)!.startsWith('19:')).toBe(true);
    expect(carried.join('').length).toBeLessThan(50_000);
  });

  it('stays within a tenth of a small window, keeping the newest', () => {
    const many = Array.from({ length: 12 }, (_, index) => message(`u${index}`, `${index}:${'w'.repeat(2000)}`));
    const carried = carriedUserMessages(undefined, many, 16_384);
    const tokens = carried.reduce((sum, text) => sum + estimateTextTokens(text), 0);
    expect(tokens).toBeLessThanOrEqual(1_700);
    expect(carried.at(-1)!.startsWith('11:')).toBe(true);
    expect(carried.some(text => /omitted for length/.test(text))).toBe(true);
  });

  it('measures dense scripts by tokens, not characters', () => {
    const cjk = Array.from({ length: 4 }, (_, index) => message(`c${index}`, `${index}:${'\u6f22'.repeat(3000)}`));
    const carried = carriedUserMessages(undefined, cjk, 32_768);
    const tokens = carried.reduce((sum, text) => sum + estimateTextTokens(text), 0);
    expect(tokens).toBeLessThanOrEqual(3_277);
  });

  it('truncates one oversized message rather than letting it take the budget', () => {
    const [only] = carriedUserMessages(undefined, [message('u', 'p'.repeat(20_000))], 400_000);
    expect(only!.length).toBeLessThan(8_100);
    expect(only).toContain('[... truncated ...]');
  });
});

describe('frameUserMessages', () => {
  it('is empty with nothing to carry', () => {
    expect(frameUserMessages(undefined)).toBe('');
    expect(frameUserMessages([])).toBe('');
  });

  it('numbers each message and says they still stand', () => {
    const text = frameUserMessages(['do A', 'also B']);
    expect(text).toContain('still');
    expect(text).toContain('<user_message n="1">\ndo A\n</user_message>');
    expect(text).toContain('<user_message n="2">\nalso B\n</user_message>');
  });
});

describe('transcriptCharsFor', () => {
  it('falls back to the fixed budget when the window is unknown', () => {
    expect(transcriptCharsFor(undefined)).toBe(TRANSCRIPT_CHARS);
    expect(transcriptCharsFor(0)).toBe(TRANSCRIPT_CHARS);
  });

  it('never goes below the fixed budget for a small window', () => {
    expect(transcriptCharsFor(16_000)).toBe(TRANSCRIPT_CHARS);
  });

  it('grows with the window, bounded by the ceiling', () => {
    const mid = transcriptCharsFor(128_000);
    expect(mid).toBeGreaterThan(TRANSCRIPT_CHARS);
    expect(transcriptCharsFor(200_000)).toBeGreaterThan(mid);
    expect(transcriptCharsFor(1_000_000)).toBe(transcriptCharsFor(2_000_000));
  });

  it('lets renderForSummary keep a long conversation whole past the fallback budget', () => {
    const long = Array.from({ length: 60 }, (_, index) => message(`l${index}`, 'z'.repeat(3000)));
    expect(renderForSummary(long, TRANSCRIPT_CHARS)).toContain('omitted for length');
    expect(renderForSummary(long, transcriptCharsFor(400_000))).not.toContain('omitted for length');
  });
});

describe('sanitizeSummary', () => {
  it('refuses an empty summary', () => {
    expect(sanitizeSummary('  \n')).toBeNull();
  });

  it('keeps a complete summary as written', () => {
    expect(sanitizeSummary(' done. ', 'end_turn')).toBe('done.');
  });

  it('keeps a summary cut off at the ceiling, saying so', () => {
    expect(sanitizeSummary('half a', 'max_tokens')).toBe(`half a\n\n${TRUNCATION_NOTE}`);
  });
});
