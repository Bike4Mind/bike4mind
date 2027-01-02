import {
  IChatHistoryItemDocument,
  IFabFileRepository,
  IOrganizationRepository,
  ISessionRepository,
  IUserRepository,
  PromptMeta,
  rebindPromptMetaSession,
  redactChatMessageForViewer,
  stripSurfaceOwnedFields,
  userSetSessionFields,
  toPersistedSummaryTrigger,
  MAX_TOOL_CALLS_CEILING,
  type WorkspaceSessionSettingsTable,
  type WorkspaceSurfaceTable,
  NotFoundError,
  secureParameters,
  assertSessionNotTemporary,
} from '@bike4mind/common';
import { z } from 'zod';
import { copyOrganizationId } from './copyOrganizationId';
import { createSession, CreateSessionAdapters } from './create';
import { resolveCopySurface, targetSurfaceSchema, type ResolveSurfaceAccess } from './surfaceTransition';

const cloneSessionSchema = z.object({
  id: z.string(),
  // Absent: the clone inherits the source's surface. Present: checked by assertSurfaceTransition.
  targetSurface: targetSurfaceSchema,
});

type CloneSessionParameters = z.infer<typeof cloneSessionSchema>;

type CloneSessionAdapters = {
  db: {
    users: IUserRepository;
    sessions: ISessionRepository;
    fabFiles: IFabFileRepository;
    organizations: Pick<IOrganizationRepository, 'findById'>;
    chatHistories: {
      findAllBySessionId: (sessionId: string) => Promise<IChatHistoryItemDocument[]>;
      create: (chat: Omit<IChatHistoryItemDocument, 'id'>) => Promise<IChatHistoryItemDocument>;
    };
  };
  /** Required to honor `targetSurface`; without it a targeted clone is refused. */
  resolveSurfaceAccess?: ResolveSurfaceAccess;
  /** The registered workspaces, so a targeted copy or move is checked against this build's table. */
  workspaceSurfaces: WorkspaceSurfaceTable;
  /** Fields the source's workspace owns, dropped from the copy. */
  workspaceSessionSettings: WorkspaceSessionSettingsTable;
} & CreateSessionAdapters;

export const cloneSession = async (
  userId: string,
  parameters: CloneSessionParameters,
  adapters: CloneSessionAdapters
) => {
  const { db } = adapters;
  const { id, targetSurface } = secureParameters(parameters, cloneSessionSchema);

  const user = await db.users.findById(userId);
  if (!user) throw new NotFoundError('User not found');

  const session = await db.sessions.shareable.findAccessibleById(user, id);
  if (!session) throw new NotFoundError('Session not found');
  assertSessionNotTemporary(session, 'copy');

  // A share/subscribe grant (findAccessibleById also matches on session.users[]/groups[], not just
  // ownership) authorizes reading the session, not walking away with an unredacted copy of whatever
  // the owner's tools returned - see promptMetaRedaction.ts's OWNER_ONLY_FUNCTION_CALL_FIELDS.
  // Hoisted above the clone params because the lake scope below keys on it for the same reason.
  const isOwner = session.userId === userId;

  const surface = await resolveCopySurface(
    session.surface,
    targetSurface,
    adapters.resolveSurfaceAccess,
    adapters.workspaceSurfaces
  );

  const buildCloneSession = {
    name: `Cloned ${session.name}`,
    organizationId: await copyOrganizationId(session.organizationId, userId, db.organizations),
    knowledgeIds: session.knowledgeIds,
    tags: session.tags ?? [],
    summary: session.summary,
    summaryAt: session.summaryAt,
    summaryTrigger: toPersistedSummaryTrigger(session.summaryTrigger),
    taggedAt: session.taggedAt,
    clonedSourceId: session.id,
    // The session's home: without it a copy made inside a product surface lands in the main list.
    surface,
    // Create-only (not in SessionUpdateRequestSchema), so a copy that drops them can never get them back.
    // Outside the isOwner gate: citationStyle is a rendering contract, and the retrieval keys only narrow.
    citationStyle: session.citationStyle,
    // temperature and maxToolCalls are plain numeric tuning knobs, safe for a share holder to inherit.
    temperature: session.temperature,
    // A stored value can predate MAX_TOOL_CALLS_CEILING, which createSession enforces.
    maxToolCalls: session.maxToolCalls && Math.min(session.maxToolCalls, MAX_TOOL_CALLS_CEILING),
    kbMaxSearches: session.kbMaxSearches,
    kbMaxRetrieves: session.kbMaxRetrieves,
    retrievalExcludeFilenameMarkers: session.retrievalExcludeFilenameMarkers,
    retrievalVectorizedOnly: session.retrievalVectorizedOnly,
    // Also outside the gate. disabledTools/disableUserIntegrations only restrict. enabledTools and
    // systemPromptId grant nothing a share holder could not set on their own create call: tools are
    // still filtered by availability per turn, and the prompt id resolves only through the
    // session-activatable allowlist (sessionActivatablePrompts.ts).
    enabledTools: session.enabledTools,
    // Keeps the copy's tool list identical to the source's, which the provider's prompt cache keys
    // on. Safe to carry: each tool's eligibility is re-checked against the reader every turn.
    autoAddedTools: session.autoAddedTools,
    disabledTools: session.disabledTools,
    disableUserIntegrations: session.disableUserIntegrations,
    systemPromptId: session.systemPromptId,
    // Carried from the source, not re-derived: the owner's scope is already correct and explicit,
    // and re-deriving here would go through the OWNERSHIP arm alone (no resolveLakeAccess is threaded
    // to this path), which cannot see a teammate-authored organization-lake file. That derives an
    // EMPTY list, and an empty list is not a narrow scope - fabFileSearchQuery skips its tag clause,
    // so it would silently widen to every lake the caller can reach. Copying also takes
    // createSession's "explicit wins" arm, so it costs no DB read.
    //
    // OWNER ONLY, unlike fork/snip which read the source with `findByIdAndUserId` and so are
    // same-user by construction. A share grant lets you read this session, not inherit its lake
    // scope: the cloner may not reach that lake at all.
    //
    // This gate is half the mechanism and does nothing on its own. `createSession`'s explicit-wins
    // arm skips the derivation whenever tags are supplied, so a copied tag gets NO reachability
    // check; the gate's only job is to route a non-owner into the derivation instead, where the
    // intersection against their own reachable lakes can drop a tag they cannot use. That
    // intersection needs `resolveLakeAccess`, which is why this function now forwards the whole
    // adapters object and the route supplies one. Without both halves a non-owner ends up narrowed
    // to a lake they cannot read, with their personal-corpus fallback off (a non-empty
    // retrievalTags reads as "already lake-scoped") and no way to clear either from the UI.
    // Same owner-only gate: a non-owner falls back to derivation, which the explicit marker would
    // otherwise suppress, leaving them with neither a copied scope nor a derived one.
    // forceKnowledgeRetrieval rides with the scope so a persisted opt-out (`false`) survives:
    // createSession reads an explicit lake scope as forced retrieval, and omitting it would turn
    // that opt-out back ON here. An ABSENT flag is deliberately left to that implication rather
    // than pinned to `false`, so a copy of a lake session predating it picks up the corrected
    // behavior; the copy then forces retrieval where its source does not.
    ...(isOwner
      ? {
          retrievalTags: session.retrievalTags,
          lakeScopeExplicit: session.lakeScopeExplicit,
          includeLibraryFiles: session.includeLibraryFiles,
          forceKnowledgeRetrieval: session.forceKnowledgeRetrieval,
          // Rides with the lake scope, which a non-owner does not inherit.
          corpusGroundingMode: session.corpusGroundingMode,
          // Injected verbatim with no allowlist, and write-only (stripped from responses), so a
          // share holder could neither read nor vet it: owner only, like the lake scope.
          systemPromptText: session.systemPromptText,
        }
      : {}),
  };
  // Forward the WHOLE adapters object, not just `db`: `resolveLakeAccess` and `logger` live on
  // CreateSessionAdapters and clone previously dropped them here, so a non-owner's derivation ran
  // with no lake arm and - crucially - no intersection, persisting a tag for a lake they may not
  // reach. fork/snip already forwarded; this brings clone in line.
  // A share holder's copy drops every owned field: the owner's explicit settings are not theirs to keep.
  const ownedFieldsSource = isOwner ? session : { surface: session.surface };
  const cloneParams = stripSurfaceOwnedFields(buildCloneSession, adapters.workspaceSessionSettings, ownedFieldsSource);
  const clonedSession = await createSession(user, cloneParams, adapters, {
    knowledgeIdsFromSourceSession: true,
    sourceOwnerPinnedFileIds: isOwner ? session.ownerPinnedFileIds : undefined,
    userSetFields: userSetSessionFields(
      session,
      adapters.workspaceSessionSettings,
      isOwner ? session.userSetFields : undefined
    ),
  });

  const messagesToClone = await db.chatHistories.findAllBySessionId(id);

  // Clone all messages from the session
  // One at a time: MongoDB does not support parallel operations in a transaction.
  for (const { id, correctsQuestId, ...source } of messagesToClone) {
    const { promptMeta, ...messageData } = redactChatMessageForViewer(source, isOwner);
    // `correctsQuestId` names a quest in the SOURCE session, so it is dropped rather than copied:
    // a copied chain link would dereference across the session boundary, and the access that
    // authorized this copy is not rechecked when the pointer is later read. Remap it through an
    // old-id to new-id table if preserving copied correction chains is ever wanted. Paired with
    // the session re-check in resolveCorrectionContext (llm/buildCorrectionContext.ts).
    await db.chatHistories.create({
      ...messageData,
      // The clone is a NEW session owned by the caller, so promptMeta.session must name it -
      // create() requires session.{id,userId} and databaseSearcher scopes deep research's quest
      // search by session.userId. See rebindPromptMetaSession.
      //
      // redactChatMessageForViewer's generic re-derives functionCalls via Omit<>, which produces
      // a structurally-identical but nominally distinct type from the zod-inferred PromptMeta
      // here - TS can't reconcile the two through the generic, so this cast bridges them.
      promptMeta: rebindPromptMetaSession(promptMeta as PromptMeta | undefined, {
        sessionId: clonedSession.id,
        userId,
      }),
      sessionId: clonedSession.id,
    });
  }

  return clonedSession;
};
