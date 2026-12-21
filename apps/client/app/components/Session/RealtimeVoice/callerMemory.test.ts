import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: h.post } }));

import { callerMemoryNote, fetchCallerMemory } from './callerMemory';

const HEADER =
  'What the caller has saved about themselves in Bike4Mind. Use it naturally when it helps. ' +
  'Do not read it out as a list and do not mention this note unless asked.';

describe('fetchCallerMemory', () => {
  beforeEach(() => vi.clearAllMocks());

  it('posts to the memory route with an empty body and returns the facts', async () => {
    h.post.mockResolvedValue({ data: { facts: ['Lives in Lisbon', 'Has a dog'] } });

    expect(await fetchCallerMemory()).toEqual(['Lives in Lisbon', 'Has a dog']);
    expect(h.post).toHaveBeenCalledWith('/api/voice/realtime/memory', {});
  });

  it('names the notebook the call starts in', async () => {
    h.post.mockResolvedValue({ data: { facts: [] } });

    await fetchCallerMemory('nb-1');

    expect(h.post).toHaveBeenCalledWith('/api/voice/realtime/memory', { sessionId: 'nb-1' });
  });

  it('resolves to [] when the request fails', async () => {
    h.post.mockRejectedValue(new Error('offline'));

    expect(await fetchCallerMemory()).toEqual([]);
  });

  it('resolves to [] when the response has no facts array', async () => {
    h.post.mockResolvedValue({ data: {} });

    expect(await fetchCallerMemory()).toEqual([]);
  });

  it('keeps only the text entries of a malformed facts array', async () => {
    h.post.mockResolvedValue({ data: { facts: ['Has a dog', 7, null, { fact: 'x' }] } });

    expect(await fetchCallerMemory()).toEqual(['Has a dog']);
  });
});

describe('callerMemoryNote', () => {
  it('builds the note as the header line followed by one "- " line per fact', () => {
    expect(callerMemoryNote(['Lives in Lisbon', 'Has a dog'])).toBe(`${HEADER}\n- Lives in Lisbon\n- Has a dog`);
  });

  it('returns null for no facts', () => {
    expect(callerMemoryNote([])).toBeNull();
  });

  it('keeps a fact with a line break on one line', () => {
    expect(callerMemoryNote(['a\nb'])).toBe(`${HEADER}\n- a b`);
  });

  it('leaves out a fact that is only white space', () => {
    expect(callerMemoryNote(['  \n ', 'Has a dog'])).toBe(`${HEADER}\n- Has a dog`);
    expect(callerMemoryNote([' \t'])).toBeNull();
  });
});
