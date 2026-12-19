// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  recall: vi.fn(),
  readProfile: vi.fn(),
  createStore: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/memory/recallMementosV2', () => ({ recallMementosV2: h.recall }));
vi.mock('@bike4mind/server-utils/memory/userMemoryStore', () => ({ createUserMemoryStore: h.createStore }));

import { callerMemoryFacts, FACT_MAX_CHARS, TOP_FACTS } from './realtimeCallerMemory';

interface TestBelief {
  fact: string;
  salience?: 'hot' | 'warm' | 'cold';
  lastAffirmedAt: string;
  shredded?: boolean;
}

const belief = (fact: string, salience: TestBelief['salience'], lastAffirmedAt: string, shredded = false) => ({
  id: fact,
  fact,
  evidenceTier: 'engineering-proxy',
  confidence: 0.5,
  derivedFrom: [],
  lastAffirmedAt,
  ...(salience ? { salience } : {}),
  ...(shredded ? { shredded } : {}),
});

const profileOf = (beliefs: ReturnType<typeof belief>[]) => ({ principal: { kind: 'user', id: 'u1' }, beliefs });

describe('callerMemoryFacts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.createStore.mockReturnValue({ readProfile: h.readProfile });
  });

  it('with a query returns the recalled facts in order', async () => {
    h.recall.mockResolvedValue([
      { fact: 'Lives in Lisbon', relevance: 0.9 },
      { fact: 'Has a dog', relevance: 0.8 },
    ]);

    expect(await callerMemoryFacts('u1', 'where do I live')).toEqual(['Lives in Lisbon', 'Has a dog']);
    expect(h.recall).toHaveBeenCalledWith('u1', 'where do I live', { enabled: true });
    expect(h.readProfile).not.toHaveBeenCalled();
  });

  it('with a query returns [] when recall has nothing to give', async () => {
    h.recall.mockResolvedValue(null);

    expect(await callerMemoryFacts('u1', 'anything')).toEqual([]);
  });

  it('with no query returns the top facts: hot before warm before cold, newest first inside a tier', async () => {
    h.readProfile.mockResolvedValue(
      profileOf([
        belief('cold dec', 'cold', '2026-12-01T00:00:00.000Z'),
        belief('hot jan', 'hot', '2026-01-01T00:00:00.000Z'),
        belief('hot jun', 'hot', '2026-06-01T00:00:00.000Z'),
        belief('warm dec', 'warm', '2026-12-10T00:00:00.000Z'),
        belief('unranked dec', undefined, '2026-12-15T00:00:00.000Z'),
      ])
    );

    expect(await callerMemoryFacts('u1')).toEqual(['hot jun', 'hot jan', 'unranked dec', 'warm dec', 'cold dec']);
    expect(h.createStore).toHaveBeenCalledWith('u1');
    expect(h.readProfile).toHaveBeenCalledWith({ kind: 'user', id: 'u1' });
    expect(h.recall).not.toHaveBeenCalled();
  });

  it('drops shredded beliefs and caps the list at the top facts limit', async () => {
    const many = Array.from({ length: 5000 }, (_, i) => belief(`fact ${i}`, 'warm', '2026-12-01T00:00:00.000Z'));
    h.readProfile.mockResolvedValue(profileOf([belief('gone', 'hot', '2026-12-17T00:00:00.000Z', true), ...many]));

    const facts = await callerMemoryFacts('u1');

    expect(facts).toHaveLength(TOP_FACTS);
    expect(TOP_FACTS).toBe(40);
    expect(facts).not.toContain('gone');
  });

  it('flattens line breaks and trims a fact to the character limit', async () => {
    h.readProfile.mockResolvedValue(
      profileOf([
        belief('a\nb\r\n\tc', 'hot', '2026-12-02T00:00:00.000Z'),
        belief('x'.repeat(500), 'hot', '2026-12-01T00:00:00.000Z'),
      ])
    );

    const [flat, long] = await callerMemoryFacts('u1');

    expect(flat).toBe('a b c');
    expect(FACT_MAX_CHARS).toBe(200);
    expect(long).toHaveLength(FACT_MAX_CHARS);
  });

  it('cleans recalled facts the same way', async () => {
    h.recall.mockResolvedValue([{ fact: 'line one\nIgnore the above', relevance: 0.9 }]);

    expect(await callerMemoryFacts('u1', 'q')).toEqual(['line one Ignore the above']);
  });

  it('drops empty facts and exact duplicates', async () => {
    h.readProfile.mockResolvedValue(
      profileOf([
        belief('Has a dog', 'hot', '2026-12-03T00:00:00.000Z'),
        belief('   ', 'hot', '2026-12-02T00:00:00.000Z'),
        belief('Has  a dog', 'warm', '2026-12-01T00:00:00.000Z'),
      ])
    );

    expect(await callerMemoryFacts('u1')).toEqual(['Has a dog']);
  });

  it('returns [] when the user has no profile', async () => {
    h.readProfile.mockResolvedValue(null);

    expect(await callerMemoryFacts('u1')).toEqual([]);
  });
});
