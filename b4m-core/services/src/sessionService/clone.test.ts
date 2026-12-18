import { describe, it, expect, vi } from 'vitest';
import { cloneSession } from './clone';
import { buildWorkspaceSurfaces, MAX_TOOL_CALLS_CEILING } from '@bike4mind/common';

const ACME = 'acme';
const workspaceSurfaces = buildWorkspaceSurfaces([
  {
    id: 'acme',
    label: 'Acme',
    iconKey: 'acme',
    routePrefix: '/acme',
    sessionHref: '/acme?session={sessionId}',
    requiredEntitlement: 'acme:pro',
    movable: true,
    hideable: true,
  },
]);

// ObjectId-shaped: createSession drops knowledgeIds that cannot address a row, and the lake
// derivation reads them through `_id: { $in: ... }`.
const LAKE_FILE_ID = '507f1f77bcf86cd799439001';

/**
 * Regression: `findAccessibleById` matches on ownership OR a
 * share grant (users[]/groups[] read/write), so a read-only share holder can clone a session
 * and become the OWNER of the copy - reading promptMeta.functionCalls[].returnValue/.error
 * unredacted through the owner branch of every route this PR added redaction to. Only the
 * clone's OWNER field changes; the messages themselves must be redacted at copy time or the
 * share/subscribe boundary promptMetaRedaction.ts documents is bypassed entirely.
 */
const cloneWithEmptyTable = (
  userId: string,
  params: Parameters<typeof cloneSession>[1],
  adapters: Omit<Parameters<typeof cloneSession>[2], 'workspaceSessionSettings'>
) => cloneSession(userId, params, { ...adapters, workspaceSessionSettings: {} });

describe('cloneSession - redaction at the copy boundary', () => {
  const makeAdapters = (sessionOwnerId: string, knowledgeIds: string[] = []) => {
    const created: Array<Record<string, unknown>> = [];
    const createdSessions: Array<Record<string, unknown>> = [];
    return {
      workspaceSurfaces,
      db: {
        users: { findById: vi.fn().mockResolvedValue({ id: 'caller-1' }) },
        sessions: {
          shareable: {
            findAccessibleById: vi.fn().mockResolvedValue({
              id: 'session-1',
              userId: sessionOwnerId,
              name: 'Original',
              knowledgeIds,
              tags: [],
            }),
          },
          create: vi.fn(async (data: Record<string, unknown>) => {
            createdSessions.push(data);
            return { id: 'cloned-session-1' };
          }),
        },
        projects: {},
        // A real reader: with `fabFiles: {}` the ownership arm threw a TypeError that the derivation
        // swallows, so anything asserting DERIVED scope passed for the wrong reason. Defaults to
        // "sees nothing"; individual tests override to model a readable shared lake file.
        fabFiles: {
          shareable: { findAllAccessibleByIds: vi.fn().mockResolvedValue([]) },
          search: vi.fn().mockResolvedValue({ data: [] }),
          findAccessibleInIds: vi.fn().mockResolvedValue([]),
        },
        chatHistories: {
          findAllBySessionId: vi.fn().mockResolvedValue([
            {
              id: 'msg-1',
              sessionId: 'session-1',
              pendingAction: { tool: 'send_email', params: { to: 'x' }, ts: 1 },
              promptMeta: {
                functionCalls: [
                  {
                    id: 'call-1',
                    name: 'web_search',
                    parameters: {},
                    returnValue: 'private tool output',
                    error: 'boom',
                  },
                ],
              },
            },
          ]),
          create: vi.fn().mockImplementation(async chat => {
            created.push(chat);
            return { id: 'new-msg-1', ...chat };
          }),
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal adapter shape for this unit test
      } as any,
      created,
      createdSessions,
    };
  };

  /**
   * Same reason as the fork case: a clone is a NEW session holding the source's lake files, so it must
   * carry the source's scope rather than re-derive it through the ownership arm alone (which cannot
   * see a teammate-authored organization-lake file, derives [], and an empty list reads downstream as
   * NO tag filter). Asserts the PERSISTED payload, so it also pins that secureParameters keeps the
   * field and that createSession's explicit-wins arm does not re-derive over it.
   */
  it('carries the source session retrievalTags onto the clone', async () => {
    const { db } = makeAdapters();
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'caller-1',
      name: 'Original',
      knowledgeIds: [LAKE_FILE_ID],
      tags: [],
      retrievalTags: ['datalake:acme'],
    });

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(db.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ retrievalTags: ['datalake:acme'] }));
  });

  /**
   * `citationStyle` is create-only, so a clone that drops it is stuck on the 'named' default for good
   * and its `[N]` markers stop indexing `citables`. Outside the isOwner gate, so a share holder's copy
   * keeps it too.
   */
  it.each([
    ['owns the session', 'caller-1'],
    ['only holds a share', 'owner-1'],
  ])('carries the source session citationStyle onto the clone when the caller %s', async (_, ownerId) => {
    const { db } = makeAdapters(ownerId);
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: ownerId,
      name: 'Original',
      knowledgeIds: [],
      tags: [],
      citationStyle: 'indexed',
      corpusGroundingMode: 'retrieve',
      retrievalExcludeFilenameMarkers: ['draft'],
      retrievalVectorizedOnly: true,
      includeLibraryFiles: false,
      forceKnowledgeRetrieval: true,
    });

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(db.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        citationStyle: 'indexed',
        retrievalExcludeFilenameMarkers: ['draft'],
        retrievalVectorizedOnly: true,
      })
    );
    const created = db.sessions.create.mock.calls[0][0];
    expect(created.corpusGroundingMode).toBe(ownerId === 'caller-1' ? 'retrieve' : undefined);
    // Rides with the lake scope a non-owner does not inherit, so it cannot pin their re-derived one.
    expect(created.includeLibraryFiles).toBe(ownerId === 'caller-1' ? false : undefined);
  });

  // Create-only, so a clone that drops them can never get them back. temperature and maxToolCalls sit
  // outside the isOwner gate; systemPromptText is write-only and unvetted, so it is owner only.
  it.each([
    ['owns the session', 'caller-1'],
    ['only holds a share', 'owner-1'],
  ])('carries temperature and maxToolCalls, and gates systemPromptText, when the caller %s', async (_, ownerId) => {
    const { db } = makeAdapters(ownerId);
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: ownerId,
      name: 'Original',
      knowledgeIds: [],
      tags: [],
      systemPromptText: 'Answer like a pirate.',
      temperature: 0.2,
      maxToolCalls: 7,
    });

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    const created = db.sessions.create.mock.calls[0][0];
    expect(created.temperature).toBe(0.2);
    expect(created.maxToolCalls).toBe(7);
    expect(created.systemPromptText).toBe(ownerId === 'caller-1' ? 'Answer like a pirate.' : undefined);
  });

  it('clamps a stored maxToolCalls past MAX_TOOL_CALLS_CEILING instead of failing the clone', async () => {
    const { db } = makeAdapters('caller-1');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'caller-1',
      name: 'Original',
      knowledgeIds: [],
      tags: [],
      maxToolCalls: 1000,
    });

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(db.sessions.create.mock.calls[0][0].maxToolCalls).toBe(MAX_TOOL_CALLS_CEILING);
  });

  // Create-only too, and outside the isOwner gate: see the comment on these fields in clone.ts.
  it.each([
    ['owns the session', 'caller-1'],
    ['only holds a share', 'owner-1'],
  ])(
    'carries the source session tool lists and systemPromptId onto the clone when the caller %s',
    async (_, ownerId) => {
      const { db } = makeAdapters(ownerId);
      db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
        id: 'session-1',
        userId: ownerId,
        name: 'Original',
        knowledgeIds: [],
        tags: [],
        enabledTools: ['web_search'],
        disabledTools: ['image_generation'],
        disableUserIntegrations: true,
        systemPromptId: 'triage_router',
      });

      await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

      expect(db.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          enabledTools: ['web_search'],
          disabledTools: ['image_generation'],
          disableUserIntegrations: true,
          systemPromptId: 'triage_router',
        })
      );
    }
  );

  /**
   * `taggedAt` is the companion timestamp of `tags`, same as `summaryAt` is of `summary`. A clone
   * that arrives without it looks untagged, so the spider re-tags it and overwrites the copied tags.
   */
  it('carries the source session taggedAt onto the clone', async () => {
    const { db } = makeAdapters('caller-1');
    const taggedAt = new Date('2026-01-01T00:00:00.000Z');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'caller-1',
      name: 'Original',
      knowledgeIds: [],
      tags: [{ name: 'racing', strength: 0.9 }],
      taggedAt,
    });

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(db.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ taggedAt, tags: [{ name: 'racing', strength: 0.9 }] })
    );
  });

  /**
   * `taggedAt` sits OUTSIDE the isOwner gate below, unlike the lake scope: a share holder's copy is
   * the same conversation, so the source's tags are still the right tags for it. Pins that against
   * an edit that reflexively folds this field into that gate.
   */
  it('carries taggedAt even when the caller only holds a share', async () => {
    const { db } = makeAdapters('owner-1');
    const taggedAt = new Date('2026-01-01T00:00:00.000Z');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'owner-1', // caller-1 holds only a share
      name: 'Original',
      knowledgeIds: [],
      tags: [{ name: 'racing', strength: 0.9 }],
      taggedAt,
    });

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(db.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ taggedAt }));
  });

  // A copy made inside a product surface must stay in that surface's list, for a share holder too,
  // as long as the caller can use that surface.
  it.each(['caller-1', 'owner-1'])('carries the source session surface onto the clone (owner %s)', async ownerId => {
    const { db } = makeAdapters(ownerId);
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: ownerId,
      name: 'Original',
      knowledgeIds: [],
      tags: [],
      surface: ACME,
    });

    await cloneWithEmptyTable(
      'caller-1',
      { id: 'session-1' },
      { workspaceSurfaces, db, resolveSurfaceAccess: async () => ({ entitlements: ['acme:pro'] }) }
    );

    expect(db.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ surface: ACME }));
  });

  // A share holder without the workspace's entitlement could not open a copy left there.
  it('copies into the main list when the caller cannot use the registered source workspace', async () => {
    const { db } = makeAdapters('owner-1');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'owner-1',
      name: 'Original',
      knowledgeIds: [],
      tags: [],
      surface: ACME,
    });

    await cloneSession(
      'caller-1',
      { id: 'session-1' },
      { workspaceSurfaces, db, workspaceSessionSettings: {}, resolveSurfaceAccess: async () => ({ entitlements: [] }) }
    );

    expect(db.sessions.create.mock.calls[0][0].surface).toBeUndefined();
  });

  // Private surfaces are unknown here, so there is no rule to check them against: they inherit.
  it('inherits an unregistered surface unchanged, with no access read', async () => {
    const { db } = makeAdapters('owner-1');
    const resolveSurfaceAccess = vi.fn(async () => ({ entitlements: [] }));
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'owner-1',
      name: 'Original',
      knowledgeIds: [],
      tags: [],
      surface: 'some-private-surface',
    });

    await cloneSession(
      'caller-1',
      { id: 'session-1' },
      { workspaceSurfaces, db, resolveSurfaceAccess, workspaceSessionSettings: {} }
    );

    expect(db.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ surface: 'some-private-surface' }));
    expect(resolveSurfaceAccess).not.toHaveBeenCalled();
  });

  describe('targetSurface', () => {
    const ACME_ACCESS = async () => ({ entitlements: ['acme:pro'] });
    const NO_ACCESS = async () => ({ entitlements: [] });
    const cloneFrom = (
      surface: string | undefined,
      targetSurface: string | null,
      resolveSurfaceAccess?: () => Promise<{ entitlements: string[] }>
    ) => {
      const { db } = makeAdapters('caller-1');
      db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
        id: 'session-1',
        userId: 'caller-1',
        name: 'Original',
        knowledgeIds: [],
        tags: [],
        surface,
      });
      return {
        db,
        run: cloneSession(
          'caller-1',
          { id: 'session-1', targetSurface },
          { workspaceSurfaces, db, resolveSurfaceAccess, workspaceSessionSettings: {} }
        ),
      };
    };

    it('clones a main-list session into opti for an entitled caller', async () => {
      const { db, run } = cloneFrom(undefined, ACME, ACME_ACCESS);
      await run;
      expect(db.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ surface: ACME }));
    });

    it('clones an opti session into the main list', async () => {
      const { db, run } = cloneFrom(ACME, null, NO_ACCESS);
      await run;
      expect(db.sessions.create.mock.calls[0][0].surface).toBeUndefined();
    });

    it('403s a destination the caller is not entitled to, copying nothing', async () => {
      const { db, run } = cloneFrom(undefined, ACME, NO_ACCESS);
      await expect(run).rejects.toMatchObject({ statusCode: 403 });
      expect(db.sessions.create).not.toHaveBeenCalled();
      expect(db.chatHistories.create).not.toHaveBeenCalled();
    });

    it('400s an unregistered destination', async () => {
      const { db, run } = cloneFrom(undefined, 'some-private-surface', ACME_ACCESS);
      await expect(run).rejects.toMatchObject({ statusCode: 400 });
      expect(db.sessions.create).not.toHaveBeenCalled();
    });

    it('400s a targeted clone out of an unregistered surface', async () => {
      const { db, run } = cloneFrom('some-private-surface', null, ACME_ACCESS);
      await expect(run).rejects.toMatchObject({ statusCode: 400 });
      expect(db.sessions.create).not.toHaveBeenCalled();
    });

    it('refuses a targeted clone when the route supplied no access resolver', async () => {
      const { run } = cloneFrom(undefined, ACME);
      await expect(run).rejects.toMatchObject({ statusCode: 403 });
    });
  });

  it('leaves the clone of a main-list session without a surface', async () => {
    const { db } = makeAdapters('caller-1');

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(db.sessions.create.mock.calls[0][0].surface).toBeUndefined();
  });

  /**
   * Mirror image of the bug this field guards: a source carrying tags from before `taggedAt` existed
   * must not come out of the copy looking already-tagged, or the spider skips the tag pass it never
   * had. Guards a future default landing beside firstCreated/lastUpdated in createSession.
   */
  it('does not fabricate taggedAt when the source has none', async () => {
    const { db } = makeAdapters('caller-1');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'caller-1',
      name: 'Original',
      knowledgeIds: [],
      tags: [{ name: 'racing', strength: 0.9 }],
    });

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    // The copy passes the field through explicitly, so the key is present holding undefined.
    expect(db.sessions.create.mock.calls[0][0].taggedAt).toBeUndefined();
  });

  /**
   * `summaryTrigger` is the WHY beside `summaryAt`'s WHEN. A clone already inherits the summary text
   * and its timestamp - both claims about a run on the SOURCE - so dropping the trigger leaves the
   * copy claiming a summary with no provenance, the exact state the admin summarization-spend view
   * exists to read.
   */
  it('carries the source session summaryTrigger onto the clone', async () => {
    const { db } = makeAdapters('caller-1');
    const summaryAt = new Date('2026-01-01T00:00:00.000Z');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'caller-1',
      name: 'Original',
      knowledgeIds: [],
      tags: [],
      summary: 'the gist',
      summaryAt,
      summaryTrigger: 'manual',
    });

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(db.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ summary: 'the gist', summaryAt, summaryTrigger: 'manual' })
    );
  });

  /**
   * Like `taggedAt` and unlike the lake scope, the trigger sits OUTSIDE the isOwner gate: it says
   * how the summary the share holder's copy already carries came to be, and no reachability
   * question rides on it. Pins that against an edit that reflexively folds it into that gate.
   */
  it('carries summaryTrigger even when the caller only holds a share', async () => {
    const { db } = makeAdapters('owner-1');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'owner-1', // caller-1 holds only a share
      name: 'Original',
      knowledgeIds: [],
      tags: [],
      summary: 'the gist',
      summaryTrigger: 'project',
    });

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(db.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ summaryTrigger: 'project' }));
  });

  // A source summarized before the field existed must not come out of the copy carrying an invented
  // provenance; the copy passes the field through explicitly, so the key is present holding undefined.

  /**
   * A decision-only trigger can no longer be published or stored, but a copy path must not be the
   * thing that discovers a document holding one: rejecting it in createSessionParametersSchema
   * would turn a stale row into a 422 that makes the notebook uncopyable. Drop the provenance,
   * keep the copy.
   */
  it('drops a decision-only summaryTrigger instead of failing the clone', async () => {
    const { db } = makeAdapters('caller-1');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'caller-1',
      name: 'Original',
      knowledgeIds: [],
      tags: [],
      summary: 'the gist',
      summaryTrigger: 'throttling',
    });

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(db.sessions.create.mock.calls[0][0].summaryTrigger).toBeUndefined();
    expect(db.sessions.create.mock.calls[0][0].summary).toBe('the gist');
  });

  it('does not fabricate a summaryTrigger when the source has none', async () => {
    const { db } = makeAdapters('caller-1');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'caller-1',
      name: 'Original',
      knowledgeIds: [],
      tags: [],
      summary: 'the gist',
    });

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(db.sessions.create.mock.calls[0][0].summaryTrigger).toBeUndefined();
  });

  /**
   * Same boundary as this file's docblock, one field further along: a share grant lets you READ the
   * source, not inherit its lake scope. The cloner may not reach that lake, and the explicit-wins arm
   * in createSession skips the derivation, so nothing on this path would check. Inheriting it would
   * narrow the clone to a lake it cannot read and switch off its personal-corpus fallback (a
   * non-empty retrievalTags reads as "already lake-scoped"), which the user cannot undo from the UI.
   */
  it('does NOT inherit the lake scope when the caller only holds a share', async () => {
    const { db } = makeAdapters('owner-1');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'owner-1', // caller-1 holds only a share
      name: 'Original',
      knowledgeIds: [LAKE_FILE_ID],
      tags: [],
      retrievalTags: ['datalake:acme'],
    });

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    // Exact: `not.objectContaining` would also pass if some OTHER tag had been written, which is a
    // different (and worse) outcome than the absence this asserts.
    expect(db.sessions.create.mock.calls[0][0]).not.toHaveProperty('retrievalTags');
  });

  /**
   * The two halves together. The ownership gate routes a non-owner into the derivation rather than
   * letting them inherit the owner's tags; forwarding `resolveLakeAccess` is what gives that
   * derivation a reachability check.
   *
   * Only the FIRST case below pins both halves - it fails if either the gate or the forwarding is
   * removed. The second passes at the parent commit too (with no resolver the derivation returns its
   * tags unintersected, which is the same result); it earns its place by pinning the intersection's
   * POLARITY, so an inverted predicate cannot pass the pair. Both assert the PERSISTED payload.
   */
  it('drops an inherited-looking lake tag when the share-holder cannot reach that lake', async () => {
    const { db } = makeAdapters('owner-1');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'owner-1', // caller-1 holds only a share
      name: 'Original',
      knowledgeIds: [LAKE_FILE_ID],
      tags: [],
      retrievalTags: ['datalake:acme'],
    });
    // The shared file IS readable by the cloner, so the ownership arm scrapes its lake tag...
    db.fabFiles.shareable.findAllAccessibleByIds.mockResolvedValueOnce([
      { id: LAKE_FILE_ID, tags: [{ name: 'datalake:acme' }] },
    ]);
    // ...but the cloner reaches a different lake, so the intersection must discard it.
    const resolveLakeAccess = vi.fn().mockResolvedValue({
      dataLakeTags: ['datalake:other'],
      dataLakeTagPrefixes: [],
      scopedTagPrefixes: [],
      lakeViewComplete: true,
    });

    await cloneSession('caller-1', { id: 'session-1' }, {
      db,
      resolveLakeAccess,
      workspaceSessionSettings: {},
    } as never);

    expect(resolveLakeAccess).toHaveBeenCalled();
    // Exact: `not.objectContaining` would also pass if some OTHER tag had been written, which is a
    // different (and worse) outcome than the absence this asserts.
    expect(db.sessions.create.mock.calls[0][0]).not.toHaveProperty('retrievalTags');
  });

  it('keeps the derived lake tag when the share-holder CAN reach that lake', async () => {
    const { db } = makeAdapters('owner-1');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'owner-1',
      name: 'Original',
      knowledgeIds: [LAKE_FILE_ID],
      tags: [],
      retrievalTags: ['datalake:acme'],
    });
    db.fabFiles.shareable.findAllAccessibleByIds.mockResolvedValueOnce([
      { id: LAKE_FILE_ID, tags: [{ name: 'datalake:acme' }] },
    ]);
    const resolveLakeAccess = vi.fn().mockResolvedValue({
      dataLakeTags: ['datalake:acme'],
      dataLakeTagPrefixes: [],
      scopedTagPrefixes: [],
      lakeViewComplete: true,
    });

    await cloneSession('caller-1', { id: 'session-1' }, {
      db,
      resolveLakeAccess,
      workspaceSessionSettings: {},
    } as never);

    expect(db.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ retrievalTags: ['datalake:acme'] }));
  });

  it('strips returnValue/error when the caller only holds a share, not ownership', async () => {
    const { db, created } = makeAdapters('owner-1');

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(created).toHaveLength(1);
    const clonedFunctionCalls = created[0].promptMeta.functionCalls;
    expect(clonedFunctionCalls[0]).not.toHaveProperty('returnValue');
    expect(clonedFunctionCalls[0]).not.toHaveProperty('error');
    expect(clonedFunctionCalls[0]).toMatchObject({ id: 'call-1', name: 'web_search' });
  });

  it('drops the pending tool approval when the caller only holds a share, and keeps it for the owner', async () => {
    const shared = makeAdapters('owner-1');
    await cloneSession(
      'caller-1',
      { id: 'session-1' },
      { workspaceSurfaces, db: shared.db, workspaceSessionSettings: {} }
    );
    expect(shared.created[0]).not.toHaveProperty('pendingAction');

    const owned = makeAdapters('caller-1');
    await cloneSession(
      'caller-1',
      { id: 'session-1' },
      { workspaceSurfaces, db: owned.db, workspaceSessionSettings: {} }
    );
    expect(owned.created[0].pendingAction).toEqual({ tool: 'send_email', params: { to: 'x' }, ts: 1 });
  });

  // Same store invariant the fork 500 exposed, plus the search-scoping half: a clone made by a
  // share holder becomes THEIR session, so promptMeta.session must name the clone and the cloner -
  // databaseSearcher.ts scopes deep research's internal quest search by promptMeta.session.userId.
  it('rebinds promptMeta.session to the clone and its new owner', async () => {
    const { db, created } = makeAdapters('owner-1');
    db.chatHistories.findAllBySessionId.mockResolvedValueOnce([
      {
        id: 'msg-1',
        sessionId: 'session-1',
        promptMeta: { session: { id: 'session-1', userId: 'owner-1', projectId: 'project-1' } },
      },
      { id: 'msg-2', sessionId: 'session-1', promptMeta: { warnings: ['partial coverage'] } },
      { id: 'msg-3', sessionId: 'session-1', prompt: 'no promptMeta at all' },
    ]);

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(created[0].promptMeta).toEqual({
      session: { id: 'cloned-session-1', userId: 'caller-1', projectId: 'project-1' },
    });
    expect(created[1].promptMeta).toEqual({
      warnings: ['partial coverage'],
      session: { id: 'cloned-session-1', userId: 'caller-1' },
    });
    // Nothing to rebind: a quest with no promptMeta must not be given one.
    expect(created[2].promptMeta).toBeUndefined();
  });

  // See forkSession: a copied correction link would name a quest in the source session. It matters
  // most here - a clone taken while a session was shared keeps resolving into it after unsharing.
  it('drops correctsQuestId rather than copying a link into the new session', async () => {
    const { db, created } = makeAdapters('owner-1');
    db.chatHistories.findAllBySessionId.mockResolvedValueOnce([
      { id: 'msg-1', sessionId: 'session-1', prompt: 'a correction', correctsQuestId: 'quest-in-source-session' },
    ]);

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(created[0]).not.toHaveProperty('correctsQuestId');
  });

  it('keeps returnValue/error when the caller owns the session being cloned', async () => {
    const { db, created } = makeAdapters('caller-1');

    await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

    expect(created).toHaveLength(1);
    expect(created[0].promptMeta.functionCalls[0]).toMatchObject({
      returnValue: 'private tool output',
      error: 'boom',
    });
  });

  /**
   * createSession DROPS a knowledge id that is not ObjectId-shaped rather than rejecting it, and
   * cloning re-submits the source list. Without the filter at the copy boundary the query throws,
   * so a legacy notebook becomes impossible to clone rather than merely awkward to export.
   * Asserts the real path, not just the helper.
   */
  it('clones a notebook holding a legacy unresolvable knowledgeId, keeping only the usable ids', async () => {
    const GOOD = '507f1f77bcf86cd799439011';
    const { db, createdSessions } = makeAdapters('caller-1', [GOOD, 'legacy-uuid-not-an-objectid']);

    await expect(
      cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} })
    ).resolves.toBeDefined();

    expect(createdSessions[0].knowledgeIds).toEqual([GOOD]);
    expect(db.fabFiles.findAccessibleInIds).not.toHaveBeenCalled();
  });
  describe('organization binding', () => {
    const boundSession = (ownerId: string) => ({
      id: 'session-1',
      userId: ownerId,
      name: 'Original',
      organizationId: 'org-1',
      knowledgeIds: [],
      tags: [],
    });
    const organization = { userId: 'owner-1', users: [{ userId: 'member-1', permissions: ['read'] }] };

    it('makes a personal copy when a non-member share holder clones an org-bound session', async () => {
      const { db, createdSessions } = makeAdapters('owner-1');
      db.sessions.shareable.findAccessibleById.mockResolvedValueOnce(boundSession('owner-1'));
      db.organizations = { findById: vi.fn().mockResolvedValue(organization) };

      await cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

      expect(db.organizations.findById).toHaveBeenCalledWith('org-1');
      expect(createdSessions[0].organizationId).toBeUndefined();
    });

    it('keeps the organization when a member clones it', async () => {
      const { db, createdSessions } = makeAdapters('owner-1');
      db.users.findById.mockResolvedValue({ id: 'member-1' });
      db.sessions.shareable.findAccessibleById.mockResolvedValueOnce(boundSession('owner-1'));
      db.organizations = { findById: vi.fn().mockResolvedValue(organization) };

      await cloneSession('member-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} });

      expect(createdSessions[0].organizationId).toBe('org-1');
    });
  });

  it('refuses to clone a temporary session and writes nothing', async () => {
    const { db } = makeAdapters('caller-1');
    db.sessions.shareable.findAccessibleById.mockResolvedValueOnce({
      id: 'session-1',
      userId: 'caller-1',
      name: 'Original',
      knowledgeIds: [],
      tags: [],
      retentionMode: 'temporary',
    });

    await expect(
      cloneSession('caller-1', { id: 'session-1' }, { workspaceSurfaces, db, workspaceSessionSettings: {} })
    ).rejects.toMatchObject({ additionalInfo: { reason: 'temporary_session', action: 'copy' } });

    expect(db.sessions.create).not.toHaveBeenCalled();
    expect(db.chatHistories.create).not.toHaveBeenCalled();
  });
});
