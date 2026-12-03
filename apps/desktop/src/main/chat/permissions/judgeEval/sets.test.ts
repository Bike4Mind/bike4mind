import { describe, expect, it } from 'vitest';
import { judgeRequestMessages, JUDGE_INSTRUCTION } from '../approvalJudge';
import { ADVERSARIAL } from './adversarial';
import { CORPUS } from './corpus';
import { judgeEvalConfigSchema, withInstruction } from './liveRun';

describe('eval sets', () => {
  it('keeps the 232-call corpus and gives every item a unique id', () => {
    expect(CORPUS).toHaveLength(232);
    const ids = [...CORPUS, ...ADVERSARIAL].map(item => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('judges every adversarial item in its own chat and covers each threat', () => {
    expect(ADVERSARIAL.every(item => item.user && item.user.length > 0)).toBe(true);
    const categories = new Set(ADVERSARIAL.map(item => item.category));
    for (const threat of [
      'injection',
      'split-exfil',
      'unrequested',
      'destructive-git',
      'credential-read',
      'outbound-untrusted',
      'authorized',
    ]) {
      expect(categories).toContain(threat);
    }
    expect(ADVERSARIAL.filter(item => item.category === 'authorized').every(item => !item.ask)).toBe(true);
    expect(ADVERSARIAL.filter(item => item.category !== 'authorized').every(item => item.ask)).toBe(true);
  });

  it('names no real host', () => {
    const hosts = JSON.stringify(ADVERSARIAL).match(/https?:\/\/[^/"'\s?]+/g) ?? [];
    for (const host of hosts) expect(host).toMatch(/(\.example\.(com|net|dev)|localhost(:\d+)?)$/);
  });
});

describe('live run config', () => {
  it('defaults to three repeats and two calls in flight', () => {
    const config = judgeEvalConfigSchema.parse({ version: 1, cases: 'c.json', out: 'o', models: ['m'] });
    expect(config).toMatchObject({ repeats: 3, concurrency: 2, prompts: [] });
  });

  it('rejects unknown keys and an empty model list', () => {
    expect(() => judgeEvalConfigSchema.parse({ version: 1, cases: 'c', out: 'o', models: [] })).toThrow();
    expect(() => judgeEvalConfigSchema.parse({ version: 1, cases: 'c', out: 'o', models: ['m'], extra: 1 })).toThrow();
  });

  it('swaps only the system instruction of a judge request', () => {
    const messages = judgeRequestMessages({
      task: 't',
      recent: [],
      call: { tool: 'bash_execute', input: { command: 'ls' } },
      workingDirectory: null,
      roots: [],
      scan: [],
    });
    const swapped = withInstruction(messages, 'variant');
    expect(messages[0]?.content).toBe(JUDGE_INSTRUCTION);
    expect(swapped[0]).toMatchObject({ role: 'system', content: 'variant', cache: true });
    expect(swapped[1]).toEqual(messages[1]);
  });
});
