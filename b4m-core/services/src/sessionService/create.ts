import {
  attachSpaceReach,
  readableGroupIds,
  secureParameters,
  DATA_LAKE_GROUNDING_MODES,
  PERSISTED_SESSION_SUMMARY_TRIGGERS,
  IAgentRepository,
  IFabFileRepository,
  IProjectRepository,
  ISessionDocument,
  ISessionOrigin,
  ISessionRepository,
  IUserDocument,
  KB_TOOL_LIMIT_MAX,
  KB_TOOL_LIMIT_MIN,
  MAX_TOOL_CALLS_CEILING,
  resolveSessionRetentionMode,
  SESSION_RETENTION_MODES,
  userSetSessionFields,
  type SpaceReach,
  type WorkspaceSessionSettingsTable,
} from '@bike4mind/common';
import {
  RETRIEVAL_EXCLUDE_MARKER_MAX_LENGTH,
  RETRIEVAL_EXCLUDE_MARKERS_MAX,
} from '@bike4mind/utils/retrievalExclusion';
import { z } from 'zod';
import { Logger } from '@bike4mind/observability';
import { canonicalId, usableSessionIds } from '../utils/objectIds';
import * as projectService from '../projectService';
import { deriveRetrievalTagsFromFiles, type DeriveRetrievalTagsAdapters } from './deriveRetrievalTags';
import { resolveLakeScopeForcedRetrieval } from './resolveLakeScopeForcedRetrieval';
import { checkKnowledgeIdAccess, type FilterAccessibleKnowledgeIdsAdapters } from './filterAccessibleKnowledgeIds';

const createSessionParametersSchema = z.object({
  name: z.string(),
  organizationId: z.string().optional(),
  knowledgeIds: z.array(z.string()).optional(),
  artifactIds: z.array(z.string()).optional(),
  agentIds: z.array(z.string()).optional(),
  systemPromptText: z.string().optional(),
  systemPromptId: z.string().optional(),
  surface: z.string().optional(),
  enabledTools: z.array(z.string()).optional(),
  disabledTools: z.array(z.string()).optional(),
  disableUserIntegrations: z.boolean().optional(),
  forceKnowledgeRetrieval: z.boolean().optional(),
  retrievalTags: z.array(z.string()).optional(),
  // Marks the `retrievalTags` above as a deliberate selection, so an EMPTY one scopes the
  // lake-memory card to nothing instead of widening to every entitled lake.
  lakeScopeExplicit: z.boolean().optional(),
  includeLibraryFiles: z.boolean().optional(),
  // Resolved from the lake at the create route (resolveLakeSessionDefaults) whenever `dataLakeId`
  // is set: the route deletes the client-sent value there, so the lake is authoritative. A session
  // that names a lake ONLY by `retrievalTags` keeps the caller's own mode, having no lake-defaults
  // merge for it to override.
  // secureParameters strips unknown keys, so it MUST be declared here or the resolved grounding mode
  // is silently dropped and the completion path falls back to size-only behavior.
  corpusGroundingMode: z.enum(DATA_LAKE_GROUNDING_MODES).optional(),
  // secureParameters strips unknown keys, so these MUST be declared here or a surface's
  // retrieval-exclusion opt-in is silently dropped at create time.
  retrievalExcludeFilenameMarkers: z
    .array(z.string().trim().min(1).max(RETRIEVAL_EXCLUDE_MARKER_MAX_LENGTH))
    .max(RETRIEVAL_EXCLUDE_MARKERS_MAX)
    .optional(),
  retrievalVectorizedOnly: z.boolean().optional(),
  citationStyle: z.enum(['named', 'indexed']).optional(),
  temperature: z.number().optional(),
  maxToolCalls: z.number().int().positive().max(MAX_TOOL_CALLS_CEILING).optional(),
  kbMaxSearches: z.number().int().min(KB_TOOL_LIMIT_MIN).max(KB_TOOL_LIMIT_MAX).optional(),
  kbMaxRetrieves: z.number().int().min(KB_TOOL_LIMIT_MIN).max(KB_TOOL_LIMIT_MAX).optional(),
  autoNamePlaceholder: z.string().optional(),
  tags: z.array(z.object({ name: z.string(), strength: z.number() })).optional(),
  summary: z.string().optional(),
  summaryAt: z.date().optional(),
  // Provenance of the summary above, carried by clone/fork/snip so a copy does not land with
  // summary text and a real summaryAt but blank WHY. Declared here because secureParameters strips
  // unknown keys, and validated here because the Mongoose write runs no validators - this schema is
  // the only check between a caller and a stored value. NOTE: declaring it makes it reachable from
  // the create route's raw body, which is why that route deletes it (see the strip there); this
  // schema is the copy paths' channel, not a client input.
  // Persisted list, not the full union - a decision-only reason names no run to have provenance for.
  // Copy paths pass their source value through toPersistedSummaryTrigger, so a document that somehow
  // holds one loses the provenance instead of failing the copy.
  summaryTrigger: z.enum(PERSISTED_SESSION_SUMMARY_TRIGGERS).optional(),
  // Companion of `tags` the way `summaryAt` is of `summary`, so clone/fork must carry it or the
  // spider gate at apps/workers/src/events/spider.ts pays to re-tag every copy; snip deliberately
  // does not. Declared here because secureParameters strips unknown keys; still not a client input,
  // since z.date() rejects the string a JSON body would carry.
  taggedAt: z.date().optional(),
  clonedSourceId: z.string().optional().nullable(),
  forkedSourceId: z.string().optional().nullable(),
  projectId: z.string().optional(),
  lastUsedModel: z.string().optional().nullable(),
  // A request may ask for 'temporary'; 'standard' never opts a forced surface out (see
  // resolveSessionRetentionMode), and it is destructured out below so it never spreads in.
  retentionMode: z.enum(SESSION_RETENTION_MODES).optional(),
});

type CreateSessionParameters = z.infer<typeof createSessionParametersSchema>;

/**
 * Compile-time guard for the manage-but-not-member admission. `preauthorizedLakeIds` must never
 * become a `createSession` input: the create route authorizes it with `canManageLake` and writes it
 * in a separate call afterwards, so no copy path (fork/snip/clone) can carry it. Adding the key to
 * the schema above resolves the argument to `false` and fails the build.
 *
 * This lives here rather than as a `@ts-expect-error` in create.test.ts because tsconfig.json
 * excludes test files, so an assertion in one is in no typecheck program and can never fail.
 */
type AssertTrue<T extends true> = T;
export type CreateSessionParametersOmitPreauthorizedLakeIds = AssertTrue<
  'preauthorizedLakeIds' extends keyof CreateSessionParameters ? false : true
>;

export interface CreateSessionAdapters {
  db: {
    sessions: ISessionRepository;
    projects: IProjectRepository;
    fabFiles: IFabFileRepository;
    agents: IAgentRepository;
  };
  /** Optional so existing callers compile; without it a failed lake-tag derivation is silent. */
  logger?: Logger;
  /** Lets the lake-tag derivation see lake-membership files - see DeriveRetrievalTagsAdapters. */
  resolveLakeAccess?: DeriveRetrievalTagsAdapters['resolveLakeAccess'];
  /** Lets a supplied lake-only file pass the access check - see filterAccessibleKnowledgeIds. */
  resolveAttachmentLakeAccess?: FilterAccessibleKnowledgeIdsAdapters['resolveAttachmentLakeAccess'];
  /**
   * Decides which workspace-ownable settings the new session records as the user's own. Without it a
   * session created on a workspace records none, leaving every such value to that workspace.
   */
  workspaceSessionSettings?: WorkspaceSessionSettingsTable;
  resolveRetentionOrganization?: (
    user: IUserDocument,
    notebookOrganizationId?: string | null
  ) => Promise<string | undefined>;
}

export interface CreateSessionOptions {
  /**
   * Set by the copy paths (clone/fork/snip): their knowledgeIds come from a session the caller was
   * already authorized to read, not from the request, and they thread no lake resolver - so the
   * access filter would drop the source's lake files. Export still re-checks access on the copy.
   */
  knowledgeIdsFromSourceSession?: boolean;
  /** The source's `ownerPinnedFileIds`, passed by a copy path only when the caller owns the source. */
  sourceOwnerPinnedFileIds?: string[];
  /**
   * Where the session is being created, resolved by the route from how the request authenticated
   * (see resolveSessionOrigin in apps/client). An option, not a parameter: the parameters are
   * parsed from request bodies, and a client must not be able to label its own origin. Copy paths
   * (clone/fork/snip) leave it unset, so a copy carries no origin.
   */
  origin?: ISessionOrigin;
  /** A copy's source's user-set fields; kept for those the copy still sets. Never from a request body. */
  userSetFields?: readonly string[];
  /** Lets `agentIds` name agents shared with the caller's Spaces. Resolved by the route, never from a request body. */
  spaceReach?: SpaceReach;
}

export const createSession = async (
  user: IUserDocument,
  parameters: CreateSessionParameters,
  adapters: CreateSessionAdapters,
  options: CreateSessionOptions = {}
) => {
  const { db } = adapters;
  const {
    knowledgeIds: rawKnowledgeIds = [],
    artifactIds = [],
    agentIds: rawAgentIds = [],
    projectId,
    retentionMode: requestedRetentionMode,
    ...rest
  } = secureParameters(parameters, createSessionParametersSchema);

  // Both arrays reference ObjectId-keyed collections; artifactIds does not. See usableSessionIds.
  // NOTE: notebookImportService writes sessions through sessionRepository.create directly, so it
  // does NOT pass through here - the read-side guards still carry rows it produces.
  const dropLogger = adapters.logger ?? Logger.globalInstance;
  const usableKnowledgeIds = usableSessionIds(rawKnowledgeIds, 'knowledge', dropLogger);
  // The creator owns the session, so what they supplied and could read is marked as their pin.
  const { kept: knowledgeIds, verified } = options.knowledgeIdsFromSourceSession
    ? { kept: usableKnowledgeIds, verified: [] }
    : await checkKnowledgeIdAccess(user, usableKnowledgeIds, adapters);
  const sourceMarks = new Set((options.sourceOwnerPinnedFileIds ?? []).map(canonicalId));
  const ownerPinnedFileIds = options.knowledgeIdsFromSourceSession
    ? knowledgeIds.map(canonicalId).filter(id => sourceMarks.has(id))
    : verified.map(canonicalId);
  const agentIds = usableSessionIds(rawAgentIds, 'agent', dropLogger);

  // Explicit wins: a caller that already resolved a lake (resolveLakeSessionDefaults) or hand-set
  // tags is authoritative, so derivation runs only for a file-seeded session that named neither.
  // Derives from the filtered ids: an unusable one addresses no file, and fabFiles is _id-keyed.
  // `lakeScopeExplicit` counts as explicit even with no tags: a caller who deliberately selected
  // no lake must not have one derived back from the files they attached.
  const retrievalTags =
    rest.retrievalTags?.length || rest.lakeScopeExplicit || knowledgeIds.length === 0
      ? rest.retrievalTags
      : await deriveRetrievalTagsFromFiles(user, knowledgeIds, adapters);

  // A declared lake scope implies forced retrieval unless the caller opted out. Reads the RESOLVED
  // tags, not the request's: the derivation arm above only runs when the scope is not explicit, so
  // the two agree wherever this can fire, and resolving first keeps that independent of arm order.
  const forceKnowledgeRetrieval = resolveLakeScopeForcedRetrieval({
    forceKnowledgeRetrieval: rest.forceKnowledgeRetrieval,
    retrievalTags,
    lakeScopeExplicit: rest.lakeScopeExplicit,
  });

  // Object-level authz: only attach agents the caller can actually access (owner +
  // user-shares + group-shares). Foreign ids are filtered out (not replaced by the query
  // result) so the caller's original order and duplicates are preserved.
  // A copy, so the Space reach never widens the caller's own object in the checks below.
  const agentViewer = options.spaceReach
    ? attachSpaceReach({ id: user.id, groups: readableGroupIds(user) }, options.spaceReach)
    : user;
  const accessibleAgentIds = agentIds.length
    ? new Set((await db.agents.shareable.findAllAccessibleByIds(agentViewer, agentIds)).map(agent => agent.id))
    : null;
  const authorizedAgentIds = accessibleAgentIds ? agentIds.filter(id => accessibleAgentIds.has(id)) : agentIds;

  const userSetFields = userSetSessionFields(rest, adapters.workspaceSessionSettings, options.userSetFields);

  // A caller may ask for temporary but never opt out of it: see resolveSessionRetentionMode.
  const retentionMode = resolveSessionRetentionMode(rest.surface, requestedRetentionMode);
  // A project shares its notebooks with every member, so a temporary session never joins one.
  const attachProjectId = retentionMode === 'temporary' ? undefined : projectId;

  const parentProject = attachProjectId ? await db.projects.shareable.findAccessibleById(user, attachProjectId) : null;
  const organizationId = parentProject?.organizationId ?? rest.organizationId;

  const buildData: Omit<ISessionDocument, 'id'> = {
    groups: [],
    users: [],
    isGlobalRead: false,
    isGlobalWrite: false,
    clonedSourceId: rest.clonedSourceId ?? null,
    forkedSourceId: rest.forkedSourceId ?? null,
    lastUsedModel: rest.lastUsedModel ?? null,

    ...rest,
    organizationId,

    // After ...rest so the derived value wins over the (absent) request value it stands in for.
    ...(retrievalTags?.length ? { retrievalTags } : {}),
    ...(forceKnowledgeRetrieval !== undefined ? { forceKnowledgeRetrieval } : {}),
    // A taggedAt with no tags would close the spider's gate on a notebook with nothing to show.
    taggedAt: rest.tags?.length ? rest.taggedAt : undefined,
    ...(options.origin ? { origin: options.origin } : {}),
    ...(userSetFields.length ? { userSetFields } : {}),
    ...(retentionMode ? { retentionMode } : {}),
    userId: user.id,
    retentionOrganizationId: await adapters.resolveRetentionOrganization?.(user, organizationId),
    knowledgeIds,
    ...(ownerPinnedFileIds.length ? { ownerPinnedFileIds } : {}),
    artifactIds,
    agentIds: authorizedAgentIds,
    firstCreated: new Date(),
    lastUpdated: new Date(),
    updatedAt: new Date(),
    createdAt: new Date(),
  };

  const notebook = await db.sessions.create(buildData);

  if (attachProjectId) {
    const project = await db.projects.shareable.findAccessibleById(user, attachProjectId);
    if (project) {
      await projectService.addSessions(user, { projectId: project.id, sessionIds: [notebook.id] }, adapters);
    }
  }

  return notebook;
};
