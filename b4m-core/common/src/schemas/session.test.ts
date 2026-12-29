import { describe, it, expect } from 'vitest';
import {
  CreateSessionRequestSchema,
  SessionUpdateRequestSchema,
  SessionIdParamSchema,
  SessionResponseSchema,
} from './session';

describe('SessionUpdateRequestSchema', () => {
  it.each(['add', 'remove'])('keeps knowledgeIdsMode %s', knowledgeIdsMode => {
    expect(SessionUpdateRequestSchema.parse({ knowledgeIds: ['f1'], knowledgeIdsMode })).toEqual({
      knowledgeIds: ['f1'],
      knowledgeIdsMode,
    });
  });

  it('rejects an unknown knowledgeIdsMode rather than falling back to replacing the list', () => {
    expect(SessionUpdateRequestSchema.safeParse({ knowledgeIds: ['f1'], knowledgeIdsMode: 'append' }).success).toBe(
      false
    );
  });

  it('drops a tutorial marker, so no client can set or clear it', () => {
    const parsed = SessionUpdateRequestSchema.parse({ name: 'x', tutorial: { owner: 'core', moduleId: 'm' } });
    expect(parsed).toEqual({ name: 'x' });
    expect(
      CreateSessionRequestSchema.parse({ name: 'x', tutorial: { owner: 'core', moduleId: 'm' } })
    ).not.toHaveProperty('tutorial');
  });

  it('accepts an empty body (every field optional - a caller can update just one thing)', () => {
    expect(SessionUpdateRequestSchema.safeParse({}).success).toBe(true);
  });

  it('accepts knowledgeIds + forceKnowledgeRetrieval together (the grounded-retrieval call)', () => {
    const result = SessionUpdateRequestSchema.safeParse({
      knowledgeIds: ['507f1f77bcf86cd799439011', '507f191e810c19729de860ea'],
      forceKnowledgeRetrieval: true,
    });
    expect(result.success).toBe(true);
  });

  it('still accepts a non-ObjectId artifactId', () => {
    const result = SessionUpdateRequestSchema.safeParse({ artifactIds: ['artifact_1756000000_ab12cd'] });
    expect(result.success).toBe(true);
  });

  /**
   * Deliberately permissive. Rename PUTs `{ ...session, name }` and tagging PUTs
   * `{ ...session, tags }`, so a session already holding an unusable knowledge id would become
   * impossible to rename or tag if this rejected. updateSession drops such entries instead -
   * see sessionService/update.test.ts.
   */
  it('accepts an unusable knowledgeId rather than blocking a rename that echoes the stored list', () => {
    const result = SessionUpdateRequestSchema.safeParse({ knowledgeIds: ['legacy-uuid-not-an-objectid'] });
    expect(result.success).toBe(true);
  });

  it.each([null, undefined])(
    'accepts lastUsedModel: %s (both mean "leave unchanged", matching the service fallback)',
    value => {
      const result = SessionUpdateRequestSchema.safeParse({ lastUsedModel: value });
      expect(result.success).toBe(true);
    }
  );

  it('strips an unrecognized field rather than erroring - id is addressed via the URL path, not the body', () => {
    const result = SessionUpdateRequestSchema.safeParse({ id: 'sess_1', name: 'renamed' });
    expect(result.success).toBe(true);
    expect(result.data).not.toHaveProperty('id');
  });

  it('rejects a wrong-typed field instead of coercing it', () => {
    expect(SessionUpdateRequestSchema.safeParse({ forceKnowledgeRetrieval: 'true' }).success).toBe(false);
  });

  /**
   * The lake scope is a TRI-state on one field, and the three arms must stay distinguishable
   * after parsing - that distinction is the contract (#3043), and updateSession derives the
   * stored `lakeScopeExplicit` sidecar from which arm this is.
   */
  describe('lakeScope', () => {
    it('keeps an explicit empty list distinguishable from an omitted one', () => {
      const emptied = SessionUpdateRequestSchema.safeParse({ lakeScope: [] });
      const omitted = SessionUpdateRequestSchema.safeParse({});
      expect(emptied.success && emptied.data.lakeScope).toEqual([]);
      // Not `[]` and not null: absent. A schema default here would collapse the two arms and
      // silently ground every untouched PUT on nothing.
      expect(omitted.success && 'lakeScope' in omitted.data).toBe(false);
    });

    it('accepts null, the spelling that clears the scope back to every reachable lake', () => {
      const result = SessionUpdateRequestSchema.safeParse({ lakeScope: null });
      expect(result.success && result.data.lakeScope).toBeNull();
    });

    it('accepts a named set of lake tags', () => {
      const result = SessionUpdateRequestSchema.safeParse({ lakeScope: ['datalake:research', 'datalake:legal'] });
      expect(result.success && result.data.lakeScope).toEqual(['datalake:research', 'datalake:legal']);
    });

    it('rejects a bare string instead of coercing it into a one-lake scope', () => {
      expect(SessionUpdateRequestSchema.safeParse({ lakeScope: 'datalake:research' }).success).toBe(false);
    });

    it('does not accept lakeScopeExplicit from a caller - the service derives it', () => {
      // Exposing the sidecar would let a caller send `[]` without it and get the OPPOSITE scope.
      const result = SessionUpdateRequestSchema.safeParse({ lakeScopeExplicit: true });
      expect(result.success && 'lakeScopeExplicit' in result.data).toBe(false);
    });

    /**
     * The regression both PR reviews flagged: `retrievalTags` is the STORED field name, and a
     * whole-session echo (a rename PUTs the session back as-is) carries the Mongoose-hydrated
     * `retrievalTags: []` on every session that never chose a scope. Naming the request field
     * `lakeScope` instead means that echo has no key this schema declares, so it is dropped
     * rather than read as "ground on no lake".
     */
    it('drops an echoed retrievalTags rather than reading it as the lake scope', () => {
      const result = SessionUpdateRequestSchema.safeParse({ name: 'renamed', retrievalTags: [] });
      expect(result.success && 'retrievalTags' in result.data).toBe(false);
      expect(result.success && 'lakeScope' in result.data).toBe(false);
    });
  });
});

describe('SessionResponseSchema lake scope', () => {
  it('returns both halves, since retrievalTags alone cannot be read back', () => {
    // Mongoose hydrates an unset array to [], so "grounds on no lake" and "never chose" are the
    // same value on the wire; lakeScopeExplicit is what separates them.
    const result = SessionResponseSchema.safeParse({
      id: 's1',
      name: 'n',
      userId: 'u1',
      retrievalTags: [],
      lakeScopeExplicit: true,
      firstCreated: new Date(),
      lastUpdated: new Date(),
    });
    expect(result.success && result.data.retrievalTags).toEqual([]);
    expect(result.success && result.data.lakeScopeExplicit).toBe(true);
  });
});

describe('SessionIdParamSchema', () => {
  it('requires id', () => {
    expect(SessionIdParamSchema.safeParse({}).success).toBe(false);
  });

  it('rejects an empty-string id rather than treating it as a valid (blank) path segment', () => {
    expect(SessionIdParamSchema.safeParse({ id: '' }).success).toBe(false);
  });

  it('parses req.query-shaped input, ignoring any real query-string keys alongside it', () => {
    const result = SessionIdParamSchema.safeParse({ id: 'sess_1', unrelatedQueryParam: 'x' });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({ id: 'sess_1' });
  });
});

describe('SessionResponseSchema', () => {
  const base = { id: 'sess_1', name: 'Untitled', userId: 'user_1', firstCreated: new Date(), lastUpdated: new Date() };

  it('requires firstCreated/lastUpdated as real Date instances (ISession never leaves them unset)', () => {
    expect(SessionResponseSchema.safeParse(base).success).toBe(true);
    expect(SessionResponseSchema.safeParse({ ...base, firstCreated: undefined }).success).toBe(false);
  });

  it('rejects a null date rather than silently coercing it (unlike z.coerce.date(), which would accept null)', () => {
    expect(SessionResponseSchema.safeParse({ ...base, firstCreated: null }).success).toBe(false);
  });
});

describe('CreateSessionRequestSchema maxToolCalls', () => {
  it('rejects a tool-call ceiling past MAX_TOOL_CALLS_CEILING', () => {
    expect(CreateSessionRequestSchema.safeParse({ name: 'n', maxToolCalls: 100_000 }).success).toBe(false);
    expect(CreateSessionRequestSchema.safeParse({ name: 'n', maxToolCalls: 50 }).success).toBe(true);
  });
});

describe('kbMaxSearches / kbMaxRetrieves', () => {
  it('create accepts integers 1-10 and an absent value', () => {
    expect(CreateSessionRequestSchema.safeParse({ name: 'n' }).success).toBe(true);
    expect(CreateSessionRequestSchema.safeParse({ name: 'n', kbMaxSearches: 1, kbMaxRetrieves: 10 }).success).toBe(
      true
    );
  });

  it('create rejects out-of-bounds and non-integer values', () => {
    for (const bad of [0, 11, -1, 2.5]) {
      expect(CreateSessionRequestSchema.safeParse({ name: 'n', kbMaxSearches: bad }).success).toBe(false);
      expect(CreateSessionRequestSchema.safeParse({ name: 'n', kbMaxRetrieves: bad }).success).toBe(false);
    }
  });

  it('update does not accept them (create-only, like maxToolCalls)', () => {
    expect(SessionUpdateRequestSchema.parse({ name: 'x', kbMaxSearches: 5, kbMaxRetrieves: 5 })).toEqual({ name: 'x' });
  });

  it('the response schema does not publish them', () => {
    expect(SessionResponseSchema.shape).not.toHaveProperty('kbMaxSearches');
    expect(SessionResponseSchema.shape).not.toHaveProperty('kbMaxRetrieves');
  });
});
