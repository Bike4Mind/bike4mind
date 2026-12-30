import { describe, expect, it } from 'vitest';
import empty from './__fixtures__/subq/empty.json';
import malformed from './__fixtures__/subq/malformed.json';
import models from './__fixtures__/subq/models.json';
import { expectDegradesOnFailure, makeContext, stubFetch } from './__fixtures__/testSupport';
import { createSubqSource, normalizeSubqModels, SUBQ_MODELS_URL } from './subq';

describe('subq source normalization', () => {
  it('keeps only the pinned Savant chat models from the live listing, sorted by id', () => {
    // The live listing also carries every Snap decision model and both -latest aliases.
    expect(normalizeSubqModels(models).map(r => r.modelId)).toEqual(['subq-savant-1.4', 'subq-savant-1.5']);
  });

  it('files each as a streaming text model on the subq backend', () => {
    for (const record of normalizeSubqModels(models)) {
      expect(record.patch).toMatchObject({
        backend: 'subq',
        vendor: 'subquadratic',
        type: 'text',
        canStream: true,
      });
    }
  });

  it('claims no name, context window, capability flag or price the endpoint does not publish', () => {
    for (const record of normalizeSubqModels(models)) {
      expect(record.patch).not.toHaveProperty('name');
      expect(record.patch).not.toHaveProperty('contextWindow');
      expect(record.patch).not.toHaveProperty('supportsVision');
      expect(record.pricing).toBeUndefined();
    }
  });

  it.each(['subq-savant-latest', 'subq-snap-1.3', 'subq-snap-latest', 'subq-preview'])('drops %s', id => {
    expect(normalizeSubqModels({ data: [{ id, object: 'model' }] })).toEqual([]);
  });

  it('skips malformed entries and non-model objects, and keeps the rest', () => {
    expect(normalizeSubqModels(malformed).map(r => r.modelId)).toEqual(['subq-savant-1.4']);
  });

  it('returns nothing for an empty or non-list payload', () => {
    expect(normalizeSubqModels(empty)).toEqual([]);
    expect(normalizeSubqModels(null)).toEqual([]);
    expect(normalizeSubqModels({ data: 'nope' })).toEqual([]);
  });
});

describe('subq source fetch', () => {
  it('is configured only when a key is resolved', () => {
    const source = createSubqSource();
    expect(source.isConfigured({ subq: 'sk-live' } as never, {})).toBe(true);
    expect(source.isConfigured({ subq: null } as never, {})).toBe(false);
  });

  it('sends the bearer credential to the models endpoint', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const restore = stubFetch((url, init) => {
      seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
      return { body: models };
    });
    try {
      await createSubqSource().fetch(makeContext());
      expect(seen).toEqual([{ url: SUBQ_MODELS_URL, auth: 'Bearer test-subq' }]);
    } finally {
      restore();
    }
  });

  it('claims no authority, since the listing is per key and per plan', async () => {
    const restore = stubFetch({ body: models });
    try {
      const result = await createSubqSource().fetch(makeContext());
      expect(result.ok).toBe(true);
      if (result.ok) {
        // An Explorer key sees a subset; absence from it must never deprecate a model.
        expect(result.authoritativeFor).toBeUndefined();
        expect(result.records).toHaveLength(2);
      }
    } finally {
      restore();
    }
  });

  it('fails rather than succeeding empty when no chat model is listed', async () => {
    const restore = stubFetch({ body: { data: [{ id: 'subq-snap-1.3', object: 'model' }] } });
    try {
      expect((await createSubqSource().fetch(makeContext())).ok).toBe(false);
    } finally {
      restore();
    }
  });

  expectDegradesOnFailure(createSubqSource);
});
