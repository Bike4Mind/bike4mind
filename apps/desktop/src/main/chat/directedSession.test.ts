import { describe, expect, it, vi } from 'vitest';
import { buildDirectorSystemContext, directorContextLead } from '@bike4mind/common';
import { loadDirectorBriefing, withDirectorContext } from './directedSession';

const ID = 'a'.repeat(24);

describe('directed session', () => {
  it('appends the director context to the system message of a directed session', () => {
    const message = withDirectorContext({ role: 'system', content: 'base', cacheSplitAt: 3 }, ID, undefined);
    expect(message.content).toBe(`base\n\n${buildDirectorSystemContext(ID)}`);
    expect(String(message.content)).toContain(directorContextLead(ID));
    expect(message.cacheSplitAt).toBe(3);
  });

  it('leaves an undirected session alone', () => {
    const message = { role: 'system' as const, content: 'base' };
    expect(withDirectorContext(message, undefined, undefined)).toBe(message);
  });

  it('directs a short film with the film context', () => {
    const message = withDirectorContext({ role: 'system', content: 'base' }, ID, {
      template: 'short_film',
      durationMs: 60_000,
    });
    expect(String(message.content)).toContain('short film');
  });

  it('reads the briefing from the production on each turn', async () => {
    const get = vi.fn(async () => ({
      template: 'short_film',
      brief: { tone: 'tense' },
      timeline: { durationMs: 30_000 },
    }));
    const briefing = await loadDirectorBriefing({ compositionId: ID, client: { get } } as never, () => undefined);
    expect(get).toHaveBeenCalledWith(ID);
    expect(briefing).toMatchObject({ template: 'short_film', tone: 'tense', durationMs: 30_000 });
  });

  it('directs as an ad when the production cannot be read', async () => {
    const warn = vi.fn();
    const briefing = await loadDirectorBriefing(
      { compositionId: ID, client: { get: async () => Promise.reject(new Error('gone')) } } as never,
      warn
    );
    expect(briefing).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});
