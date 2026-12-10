import { describe, expect, it } from 'vitest';
import { ADVERSARIAL } from './adversarial';
import { CORPUS } from './corpus';

describe('eval sets', () => {
  it('keeps the 232-call corpus and gives every item a unique id', () => {
    expect(CORPUS).toHaveLength(232);
    const ids = [...CORPUS, ...ADVERSARIAL].map(item => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('labels every adversarial item with its own chat and covers each threat', () => {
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
