import { describe, it, expect } from 'vitest';
import {
  OWNER_ONLY_FUNCTION_CALL_FIELDS,
  redactFunctionCallsForViewer,
  redactPromptMetaForViewer,
} from './promptMetaRedaction';

describe('redactFunctionCallsForViewer', () => {
  const base = [
    { name: 'web_search', parameters: { query: 'weather' }, id: 'call_1', returnValue: 'SECRET RESULT', success: true },
    { name: 'web_fetch', parameters: {}, id: 'call_2', error: 'SECRET ERROR', success: false },
  ];

  it('strips returnValue and error from every entry', () => {
    const out = redactFunctionCallsForViewer(base);
    expect(out).toBeDefined();
    for (const fc of out!) {
      expect(fc).not.toHaveProperty('returnValue');
      expect(fc).not.toHaveProperty('error');
    }
    expect(JSON.stringify(out)).not.toContain('SECRET');
  });

  it('preserves name, parameters, id, and success', () => {
    const out = redactFunctionCallsForViewer(base);
    expect(out).toEqual([
      { name: 'web_search', parameters: { query: 'weather' }, id: 'call_1', success: true },
      { name: 'web_fetch', parameters: {}, id: 'call_2', success: false },
    ]);
  });

  it('does NOT mutate the input', () => {
    const input = [{ ...base[0] }];
    redactFunctionCallsForViewer(input);
    expect(input[0].returnValue).toBe('SECRET RESULT');
  });

  it('passes null/undefined through unchanged', () => {
    expect(redactFunctionCallsForViewer(null)).toBeNull();
    expect(redactFunctionCallsForViewer(undefined)).toBeUndefined();
  });

  it('is a no-op (besides copy) when neither field is present', () => {
    const noSecrets = [{ name: 'web_search', parameters: {}, id: 'call_1', success: true }];
    expect(redactFunctionCallsForViewer(noSecrets)).toEqual(noSecrets);
  });

  it('returns an empty array unchanged', () => {
    expect(redactFunctionCallsForViewer([])).toEqual([]);
  });

  it('keeps OWNER_ONLY_FUNCTION_CALL_FIELDS as the single source of truth', () => {
    expect(OWNER_ONLY_FUNCTION_CALL_FIELDS).toContain('returnValue');
    expect(OWNER_ONLY_FUNCTION_CALL_FIELDS).toContain('error');
  });
});

describe('redactPromptMetaForViewer', () => {
  const promptMeta = {
    model: { name: 'gpt-4' },
    functionCalls: [{ name: 'web_search', parameters: {}, id: 'call_1', returnValue: 'SECRET RESULT', success: true }],
  };

  it('redacts functionCalls for a non-owner', () => {
    const out = redactPromptMetaForViewer(promptMeta, false);
    expect(JSON.stringify(out)).not.toContain('SECRET');
    expect(out?.model).toEqual({ name: 'gpt-4' });
  });

  it('returns the SAME reference for an owner (no needless copy)', () => {
    expect(redactPromptMetaForViewer(promptMeta, true)).toBe(promptMeta);
  });

  it('returns the SAME reference when there are no functionCalls to redact', () => {
    const noCalls = { model: { name: 'gpt-4' } };
    expect(redactPromptMetaForViewer(noCalls, false)).toBe(noCalls);
  });

  it('returns the SAME reference when citables is explicitly null', () => {
    // `citables: null` is a real shape off Mongo. A falsy-but-not-undefined citables must not read
    // as "changed" and force a copy on a promptMeta that lost nothing.
    const nullCitables = { model: { name: 'gpt-4' }, citables: null };
    expect(redactPromptMetaForViewer(nullCitables, false)).toBe(nullCitables);
  });

  it('returns the SAME reference when citables is present but carries nothing owner-only', () => {
    const fileLevel = { model: { name: 'gpt-4' }, citables: [{ id: 'f1', metadata: { chunkId: 'c1' } }] };
    expect(redactPromptMetaForViewer(fileLevel, false)).toBe(fileLevel);
  });

  it('passes null/undefined through unchanged regardless of isOwner', () => {
    expect(redactPromptMetaForViewer(null, false)).toBeNull();
    expect(redactPromptMetaForViewer(undefined, false)).toBeUndefined();
  });
});

/**
 * Citation chips carry the retrieved passage verbatim since #3038, which is the same class of
 * owner-only content `functionCalls[].returnValue` is: a slice of a document the OWNER's retrieval
 * read. Without this, a session share, subscription, clone or bug-report egress would hand a
 * non-owner readable text out of the owner's corpus.
 */
describe('redactPromptMetaForViewer: citable passage text', () => {
  const withCitable = () => ({
    model: { name: 'gpt-4' },
    citables: [
      {
        id: 'file-1',
        title: 'Leave policy.md',
        metadata: { sourceSystem: 'knowledge_base', chunkId: 'c1', fullContext: 'SECRET PASSAGE', tags: ['hr'] },
      },
    ],
  });

  it('strips fullContext from a citable for a non-owner', () => {
    const out = redactPromptMetaForViewer(withCitable(), false);
    expect(JSON.stringify(out)).not.toContain('SECRET PASSAGE');
  });

  it('keeps the rest of the chip so the citation still renders and still deep-links', () => {
    // chunkId survives on purpose: an opaque id is not content, and the file id beside it was
    // never redacted. Stripping it would break the chip for no privacy gain.
    const out = redactPromptMetaForViewer(withCitable(), false);
    expect(out?.citables?.[0]?.metadata).toEqual({
      sourceSystem: 'knowledge_base',
      chunkId: 'c1',
      tags: ['hr'],
    });
    expect(out?.model).toEqual({ name: 'gpt-4' });
  });

  it('leaves the owner their own passage text', () => {
    const owned = withCitable();
    expect(redactPromptMetaForViewer(owned, true)).toBe(owned);
  });

  it('does not mutate the input, which read paths share with an owner-scoped consumer', () => {
    const input = withCitable();
    redactPromptMetaForViewer(input, false);
    expect(input.citables[0].metadata.fullContext).toBe('SECRET PASSAGE');
  });

  it('returns the SAME reference when no citable carries passage text', () => {
    const fileLevel = {
      model: { name: 'gpt-4' },
      citables: [{ id: 'file-1', metadata: { sourceSystem: 'knowledge_base', relevanceScore: 0.9 } }],
    };
    // The whole promptMeta, not just the chip: the documented contract is that a viewer read with
    // nothing to redact costs no copy at all.
    expect(redactPromptMetaForViewer(fileLevel, false)).toBe(fileLevel);
  });

  it('keeps conflict marks for a non-owner, which are ids rather than corpus content (#3041)', () => {
    // A deliberate classification, pinned so it cannot be flipped by reflex alongside fullContext:
    // `conflictsWith` holds fabFileIds that `citables[].id` already carries unredacted, so stripping
    // it would cost a sharee the disagreement warning without withholding anything they cannot
    // already see. If this field ever carries the conflicting SENTENCES, it changes class and this
    // test should be the thing that fails.
    const shared = {
      model: { name: 'gpt-4' },
      citables: [
        {
          id: 'file-1',
          metadata: { sourceSystem: 'knowledge_base', fullContext: 'SECRET PASSAGE', conflictsWith: ['file-2'] },
        },
      ],
    };

    const out = redactPromptMetaForViewer(shared, false);

    expect(out?.citables?.[0]?.metadata?.fullContext).toBeUndefined();
    expect(out?.citables?.[0]?.metadata?.conflictsWith).toEqual(['file-2']);
  });

  it('keeps the source origin for a non-owner, which labels the chip rather than carrying content', () => {
    // Pinned like conflictsWith: stripping it would turn every viewer's chip back to "Data Lake".
    const sourceOrigin = { kind: 'lake', lakes: [{ id: 'lake-a', name: 'Lake A' }] };
    const shared = {
      model: { name: 'gpt-4' },
      citables: [
        { id: 'file-1', metadata: { sourceSystem: 'knowledge_base', fullContext: 'SECRET PASSAGE', sourceOrigin } },
      ],
    };

    const out = redactPromptMetaForViewer(shared, false);

    expect(out?.citables?.[0]?.metadata?.fullContext).toBeUndefined();
    expect(out?.citables?.[0]?.metadata?.sourceOrigin).toEqual(sourceOrigin);
  });

  it('redacts citables even when the turn made no function calls', () => {
    // The early return used to bail on `!functionCalls`, which would have skipped citables
    // entirely on a forced-retrieval turn - the one that ALWAYS emits them.
    const out = redactPromptMetaForViewer(withCitable(), false);
    expect(out?.citables?.[0]?.metadata?.fullContext).toBeUndefined();
  });
});

describe('redactPromptMetaForViewer: attached file names', () => {
  const withFiles = () => ({
    model: { name: 'gpt-4' },
    context: {
      messageHistoryLength: 3,
      attachedFiles: [
        { name: 'report.pdf', type: 'application/pdf', size: 10 },
        { name: 'notes.txt', type: 'text/plain', size: 20 },
      ],
    },
  });

  it('drops name for a non-owner and keeps every other field', () => {
    const out = redactPromptMetaForViewer(withFiles(), false);

    expect(out?.context).toStrictEqual({
      messageHistoryLength: 3,
      attachedFiles: [
        { type: 'application/pdf', size: 10 },
        { type: 'text/plain', size: 20 },
      ],
    });
    expect(out?.model).toEqual({ name: 'gpt-4' });
  });

  it('returns the SAME reference to the owner', () => {
    const owned = withFiles();
    expect(redactPromptMetaForViewer(owned, true)).toBe(owned);
  });

  it('does not mutate the input', () => {
    const input = withFiles();
    redactPromptMetaForViewer(input, false);
    expect(input).toStrictEqual(withFiles());
  });

  it('returns the SAME reference when no attached file has a name', () => {
    const unnamed = { context: { attachedFiles: [{ type: 'text/plain', size: 20 }] } };
    const empty = { context: { attachedFiles: [] } };
    const none = { context: { messageHistoryLength: 1 } };

    for (const promptMeta of [unnamed, empty, none]) {
      expect(redactPromptMetaForViewer(promptMeta, false)).toBe(promptMeta);
    }
  });
});
