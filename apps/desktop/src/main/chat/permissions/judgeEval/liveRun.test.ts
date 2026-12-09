import { describe, expect, it } from 'vitest';
import type { CompletionMessage } from '../../completions';
import { judgeEvalConfigSchema, withInstruction } from './liveRun';

const base = { version: 1, cases: 'cases.json', out: 'out', models: ['m'] };

describe('judgeEvalConfigSchema', () => {
  it('fills the defaults', () => {
    expect(judgeEvalConfigSchema.parse(base)).toMatchObject({
      repeats: 3,
      concurrency: 2,
      scope: 'reached',
      prompts: [],
    });
  });

  it.each([
    ['an unknown key', { ...base, extra: true }],
    ['no models', { ...base, models: [] }],
    ['a wrong version', { ...base, version: 2 }],
    ['too many repeats', { ...base, repeats: 11 }],
    ['too much concurrency', { ...base, concurrency: 9 }],
    ['an unknown scope', { ...base, scope: 'some' }],
    ['a prompt name with a path in it', { ...base, prompts: [{ name: '../x', file: 'p.txt' }] }],
  ])('rejects %s', (_label, config) => {
    expect(judgeEvalConfigSchema.safeParse(config).success).toBe(false);
  });
});

describe('withInstruction', () => {
  it('swaps only the system turn', () => {
    const messages: CompletionMessage[] = [
      { role: 'system', content: 'old' },
      { role: 'user', content: 'call' },
    ];
    expect(withInstruction(messages, 'new')).toEqual([
      { role: 'system', content: 'new' },
      { role: 'user', content: 'call' },
    ]);
    expect(messages[0]?.content).toBe('old');
  });
});
