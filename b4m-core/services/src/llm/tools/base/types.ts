import type { BaseStorage } from '@bike4mind/utils';
import type { ILatticeModelRepository } from '../../../latticeService/latticeModelService';
import type { RetrievalExclusionOptions } from '@bike4mind/utils/retrievalExclusion';
import { type ICompletionBackend, type ICompletionOptionTools } from '@bike4mind/llm-adapters';
import type { DecisionToolRequest } from '../implementation/decide/request';
import type { SlackAssistantBackend } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import type { UrlProvenance } from './urlProvenance';
import { GetEffectiveApiKeyAdapters } from '../../../apiKeyService';
import type { GeneratedImageCounter } from '../../recordGeneratedImages';
import type { OperationalBillingAdapters } from '../../../billing/recordOperationalUsage';
import type { OperationalBillingCheck } from '../../../billing/isOperationalBillingEnabled';
import type { ArtifactToolDb } from '../implementation/artifacts/adapters';
import {
  IChatHistoryItemDocument,
  IChatHistoryItemRepository,
  ISessionRepository,
  IUserDocument,
  IFabFileRepository,
  IFabFileChunkRepository,
  IUserRepository,
  IProjectRepository,
  IDataLakeAccessGrantRepository,
  IDataLakeRepository,
  IFallbackLakeSettingsRepository,
  ISkillRepository,
  ImageModerationIncident,
  IUsageEventRepository,
  IOrganizationRepository,
  ILakeAccessEventRepository,
  IScopedSettingsRepository,
  ILakeMembershipRemovalRepository,
  ILakeConfigChangeEventRepository,
  ILakeMembershipChangeEventRepository,
  ModelInfo,
  type ApiKeyModelAdmission,
  type AuthOrigin,
  type CitableSource,
  type DecisionResponse,
  type ReadOrgModelPolicy,
} from '@bike4mind/common';
import type { LakeSpaceMembership } from '../../../dataLakeService/resolveLakeReadAccess';
import type { OnFeatureUsed } from '../../reportFeatureUsed';

/**
 * Strips comments from source code, returning the stripped text, or `null` when the
 * language is unsupported or unparsable (caller falls back to whitespace-only
 * normalization). Injected by the CLI host, which owns the web-tree-sitter dependency;
 * absent in other harnesses. Used by the opt-in `minified` mode of `file_read`.
 */
export type CodeMinifier = (source: string, ext: string) => Promise<string | null>;

/**
 * Agent-scoped knowledge-base restriction, honored by the KB tools (search + retrieve).
 * Tri-state contract - presence of the OBJECT is the scoping signal, so emptiness stays
 * meaningful (a bare string[] would collapse "unscoped" and "scoped-to-nothing"):
 *   - undefined          => UNSCOPED: normal KB behavior (owner + shared + data lakes).
 *   - { fileIds: [...] } => HARD-SCOPED to exactly those files; never widens beyond them.
 *   - { fileIds: [] }    => SCOPED-TO-NOTHING: KB returns nothing, never falls back owner-wide.
 */
export interface KbScope {
  fileIds: string[];
}

/**
 * Token + cost report for a single tool-internal `llm.complete()` call. Tools that
 * generate via their own LLM (deep_research, blog_draft, edit_file, ...) emit one of
 * these through `ToolContext.onToolLlmUsage` so a billing host can fold nested spend
 * into its ledger. `costUsd` is priced with the tool's OWN model (see
 * recordToolOperationalUsage), so consumers must accumulate the USD directly rather
 * than re-pricing the tokens at some other model's rate.
 *
 * The agent executor accumulates these into `ToolUsageTotals`
 * (apps/workers/src/queueHandlers/agentExecutor.billing.ts) - same fields minus `model`,
 * kept in sync by hand. Keep both in step on a rename.
 */
export type ToolLlmUsage = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  /** USD priced on the ledger-named model; equals `costUsd` unless the call ran on a substitute. */
  chargedCostUsd?: number;
};

export type { DecisionToolRequest } from '../implementation/decide/request';

/**
 * The host's execution seam for `decide`. Returns the same envelope the public route serializes,
 * so a tool answer and an API answer cannot drift.
 */
export type DecideToolFn = (params: {
  userId: string;
  user: IUserDocument;
  logger: Logger;
  authOrigin: AuthOrigin;
  /** Trusted turn principal and active billing account, never model-authored arguments. */
  apiKeyId?: string;
  organizationId?: string;
  request: DecisionToolRequest;
}) => Promise<DecisionResponse>;

/**
 * The host's seam that resolves a turn's Slack backend (ToolContext.slackAssistant): null unless
 * the turn is the user's own session and their Slack link is `connected`.
 */
export type ResolveSlackAssistantFn = (params: {
  userId: string;
  authOrigin: AuthOrigin;
  /** From the already-loaded user, so a host can skip the lookup for users with no Slack link. */
  slackUserId?: string;
}) => Promise<SlackAssistantBackend | null>;

export interface ToolContext {
  /** The only principal signal a tool call carries - identical whether this turn is a live chat
   * message or an autonomous agent-executor run. Lake access audit events (recordLakeAccessEvent)
   * record every ToolContext-driven read as principalKind: 'user' for this reason; distinguishing
   * an agent run would need a new marker threaded through here first. */
  userId: string;
  user: IUserDocument; // Full user document for tools that need user data (e.g., blog integration)
  /**
   * Session (notebook) id of the current chat. Threaded through so file-generating tools
   * can persist their output as a session-scoped FabFile (see persistGeneratedFileAsFabFile).
   * Optional because some non-chat tool harnesses build a context without a session.
   */
  sessionId?: string;
  /**
   * Quest (turn) id of the current chat, for lake-access audit rows (recordLakeAccessEvent) to
   * join back to their turn, and the key for save_content_to_data_lake's per-turn save count (a quota,
   * not an access check) - never authorization data. Optional for the
   * same reason as `sessionId`, plus one agent-mode-specific case: an agent execution's real Quest
   * id is only known from the point `agentExecutor` resolves it (see the dispatch-time capture in
   * `agentExecute.ts` and its resume-path fallback) - a tool call before that point genuinely has
   * none to supply. On the agent path this must come from that resolved id
   * (`AgentExecution.linkedQuestId`), never from `AgentExecution.questId`, which holds different
   * things depending on which dispatcher created the execution and so cannot be interpreted by any
   * consumer - see its own doc comment.
   */
  questId?: string;
  requestConfirmation?: (action: { tool: string; params: Record<string, unknown>; ts: number }) => Promise<void>;
  /**
   * The URLs this turn has seen in text the model did not write. When set, web_fetch and edit_image
   * fetch only those; when absent (hosts that do not track it) they fetch any URL.
   */
  urlProvenance?: UrlProvenance;
  slackDestination?: { workspaceId: string; channelId: string; threadTs: string };
  logger: Logger;
  db: GetEffectiveApiKeyAdapters['db'] & {
    latticeModels?: Pick<ILatticeModelRepository, 'create' | 'findById' | 'update'>;
    // Extended db adapters for tools that need them
    fabfiles?: IFabFileRepository;
    /**
     * The image tools bump the session's imageCount through this (see recordGeneratedImages).
     * `findAllByIds` pairs with `quests` below for resolveOwnedGeneratedImageUrl.
     */
    sessions?: GeneratedImageCounter & Partial<Pick<ISessionRepository, 'findAllByIds'>>;
    /**
     * Owner lookup for generated-image keys (see resolveOwnedGeneratedImageUrl). Absent (or
     * `sessions.findAllByIds` absent) means every generated key is refused - fail closed.
     * `claimLakeSaveSlot` holds save_content_to_data_lake's per-turn count on the quest; without it
     * (or without `questId`) that tool counts per tool build instead.
     */
    quests?: Pick<IChatHistoryItemRepository, 'findSessionIdsByImage'> &
      Partial<Pick<IChatHistoryItemRepository, 'claimLakeSaveSlot'>>;
    fabfilechunks?: Pick<
      IFabFileChunkRepository,
      | 'findByFabFileId'
      | 'findVectorsByFabFileIds'
      | 'findTextsByFabFileId'
      | 'countByFabFileId'
      // The models a corpus was ACTUALLY embedded with (describe_knowledge_base). Optional like
      // the rest of this repo: absent, that tool reports the platform default alone and says so.
      | 'distinctRetrievalIndexModelsByFabFileIds'
      // Kept a superset match with ChatCompletionFeatures.ts's DatabaseAdapters.fabfilechunks
      // (which feeds this via ToolBuilder), so a future literal here cannot silently drop the
      // method semanticDataLakeSearch's residency gate depends on with no type error.
      | 'annResidentFabFileIds'
    >;
    // incrementCurrentStorage: save_content_to_data_lake's lake join moves the file's billed bytes
    // (reassignStorageOwner). Optional so a read-only host still type-checks; that tool refuses without it.
    users?: Pick<IUserRepository, 'findById'> & Partial<Pick<IUserRepository, 'incrementCurrentStorage'>>;
    projects?: IProjectRepository;
    // 'find' is forwarded straight to createFabFile (persistGeneratedFileAsFabFile), for its
    // fallback tagger's prefix-overlap check.
    dataLakes?: Pick<
      IDataLakeRepository,
      | 'findActiveByUserTags'
      | 'findActiveByUserTagsAndEntitlements'
      // #3055's count-only companion query - see getDynamicDataLakeTags.ts's DataLakeAccessContext,
      // which this type must satisfy at every knowledge-tool call site.
      | 'countGateExcludedLakes'
      | 'findByDatalakeTag'
      | 'findById'
      | 'find'
      // Required, not optional, and that is the point: it is the anchor for the ownership-supersession
      // read that narrows the retrieval creator arm, so every host that can retrieve has to wire it
      // rather than silently degrade to bare creator provenance.
      | 'findIdsCreatedBy'
    > &
      // The data-lake write tools (list_my_data_lakes, create_data_lake, save_content_to_data_lake).
      // Optional per method so a read-only host still type-checks; those tools refuse cleanly when
      // one is missing (see dataLakeContent/adapters.ts).
      Partial<
        Pick<
          IDataLakeRepository,
          | 'findAccessible'
          | 'findBySlug'
          | 'findBySlugAmongIds'
          | 'create'
          // The per-user lake cap create_data_lake checks before creating.
          | 'countCountedCreatedBy'
          | 'setStats'
          | 'activateIfDraft'
          // The owner transfer a save's lake join triggers (reassignStorageOwner).
          | 'findByDatalakeTags'
        >
      >;
    /**
     * Optional overlay lookup for a static (registry) lake's `systemPrompt` (Phase 2 - see
     * IFallbackLakeSetting). Used only by getAccessibleDataLakePrompts' registry-candidate branch;
     * absent means zero registry lakes ever contribute an injected prompt.
     */
    fallbackLakeSettings?: Pick<IFallbackLakeSettingsRepository, 'findByLakeIds'>;
    /** Optional skill repository - present when the host wires `/api/skills`. Used by the `skill` LLM tool. */
    skills?: Pick<ISkillRepository, 'findAccessibleByNameForUser' | 'listAccessibleInvocableForUser'>;
    /**
     * Audit-trail repo for blocked images. Optional - the image_generation/edit_image
     * tools construct their own RekognitionImageModerationService inline and call it regardless
     * of whether this is wired (fail-closed on the block itself); a missing repo only drops the
     * incident audit record, not the block.
     */
    imageModerationIncidents?: { record(input: ImageModerationIncident): Promise<unknown> };
    /**
     * Analytics sink for recording non-chat AI spend (e.g. KB query embeddings). Present on
     * the chat/agent paths (the full service db flows in); absent on lean tool harnesses,
     * where recording degrades to a no-op.
     */
    usageEvents?: Pick<IUsageEventRepository, 'record'>;
    /**
     * Lets tool-internal operational spend (KB query embeddings, tool `llm.complete` calls) debit
     * credits under the operational billing policy. Absent, that spend is recorded only.
     */
    operationalBilling?: OperationalBillingAdapters;
    /**
     * Owner lookup for usage attribution (`findById`) plus the org-membership resolution the
     * data-lake retrieval resolver needs internally (`findMembershipOrgIds`, #1674). Required -
     * an absent resolver would silently drop every org lake from retrieval.
     */
    organizations: Pick<IOrganizationRepository, 'findById' | 'findMembershipOrgIds' | 'findIdsWithAdminRights'> &
      // Same reason as `users.incrementCurrentStorage` above.
      Partial<Pick<IOrganizationRepository, 'incrementCurrentStorage'>>;
    /**
     * Access-grant lookup shared by two independent optional features:
     * - the retrieval resolver's grant arm, so a lake the caller reaches only by an
     *   owner/curator grant grounds chat as it browses (`listByPrincipal`, see
     *   getDynamicDataLakeAccess);
     * - the per-turn manage re-check on a session's `preauthorizedLakeIds`
     *   (`listActiveByLakes`, filterStillManagedLakes). REQUIRED in practice on any host that
     *   creates pre-authorized sessions: without it the curator / org-grant / transferred-owner
     *   rungs cannot resolve, so the re-check revokes a maintainer whose rights are in fact intact.
     * Optional here - absent means both features resolve lake access with no grant arm.
     */
    dataLakeAccessGrants?: Pick<IDataLakeAccessGrantRepository, 'listByPrincipal' | 'listActiveByLakes'> &
      // Manage-gate grant snapshot and the new lake's owner-grant seed, for the data-lake write tools.
      Partial<Pick<IDataLakeAccessGrantRepository, 'listByLake' | 'upsertGrant'>>;
    /** Live Space membership for Space reader grants (getDynamicDataLakeAccess). Absent -> none. */
    spaceMembership?: LakeSpaceMembership;
    /**
     * The rest of what the data-lake write tools need (addFileToDataLake's restore lookup and its
     * config/membership audit sinks). Optional - absent, those tools report themselves unavailable
     * on this surface instead of writing without an audit trail.
     */
    lakeMembershipRemovals?: Pick<ILakeMembershipRemovalRepository, 'findLive'>;
    lakeConfigChangeEvents?: Pick<ILakeConfigChangeEventRepository, 'record'>;
    lakeMembershipChangeEvents?: Pick<ILakeMembershipChangeEventRepository, 'record'>;
    /**
     * Lake access audit sink. Optional - a host that hasn't wired it in degrades to a
     * silent no-op (see recordLakeAccessEvent) rather than blocking retrieval.
     */
    lakeAccessEvents?: Pick<ILakeAccessEventRepository, 'record'>;
    /**
     * Scoped-settings overlay for org/owner setting rungs (epic #1658 seam). Optional -
     * `resolveSearchBudgets` falls back to the byte-identical platform path when this is absent,
     * so a lean tool harness that omits it keeps platform-only resolution rather than failing.
     */
    scopedSettings?: Pick<IScopedSettingsRepository, 'findOverrides'>;
  } & ArtifactToolDb;
  /**
   * Caller's RESOLVED entitlement keys (subscription- + tag-derived), resolved app-side
   * and passed down so entitlement-gated data lakes resolve in retrieval tools. Empty/
   * absent means tag-only matching (the neutral default). See getDynamicDataLakeAccess.
   */
  entitlementKeys?: string[];
  /** Resolve current plan access lazily; failures must reach model admission. */
  getEntitlements?: () => Promise<string[]>;
  /**
   * The turn's active organization, already authorization-validated upstream on the web and
   * public API paths (resolveActiveOrg) but NOT on every host (Slack), so a tool that scopes a
   * write by it must re-check membership itself - see create_data_lake. Absent = personal context.
   */
  organizationId?: string;
  /** Policy scope is independent of the tool's personal/organization data-write scope. */
  governingOrgModelPolicy?: ReadOrgModelPolicy;
  /**
   * How the turn was authenticated (see AuthOrigin). Required so that every door that runs tools
   * has to decide it: a tool that must refuse non-session turns checks `authOrigin === 'session'`
   * and fails closed, never reading a missing `apiKeyId` as a session. Agrees with `apiKeyId`
   * (enforced where the context is built - see generateTools).
   */
  authOrigin: AuthOrigin;
  /**
   * The `b4m_live_` key that authenticated the turn, when one did (`/api/chat`, `/api/v1/turns`).
   * Server-derived from `req.apiKeyInfo`, never from a request body. Attribution only: a lake
   * write the tool drives is audited under the key (see buildToolAccessContext), while
   * authorization still runs as `userId`. Present exactly when `authOrigin` is `apiKey`.
   */
  apiKeyId?: string;
  /**
   * Model admission context from the key that enrolled a mission. Wake permissions and billing use the owner.
   */
  apiKeyModelAdmission?: ApiKeyModelAdmission;
  /**
   * Generic retrieval-exclusion filter for the knowledge tools (search + retrieve arms),
   * resolved from the session and threaded down via the tool-builder deps (mirrors
   * entitlementKeys). Keeps excluded/unvectorized lake files out of retrieval AND citations so
   * the tools agree with the surface's listing predicate. Every tool-build path that serves a
   * session (chat completion, agent execution, delegated subagents) must populate this from the
   * session or the knowledge tools fail OPEN. Absent = no exclusion (default).
   */
  retrievalFilter?: RetrievalExclusionOptions;
  /**
   * Agent-scoped KB restriction (see KbScope). Set server-side from trusted agent config
   * (never from request input) and threaded down via the tool-builder deps like
   * retrievalFilter. When present, the KB tools read ONLY the listed files and must never
   * consult owner-wide access (getDynamicDataLakeAccess). Absent on all non-agent paths.
   *
   * INVARIANT: any NEW tool that reads db.fabfiles / db.fabfilechunks must honor kbScope
   * (reject / restrict to scope.fileIds) - today only search_knowledge_base,
   * retrieve_knowledge_content, count_knowledge_base and describe_knowledge_base do, and the embed
   * surface stays safe only because its tool resolver excludes every other fabfiles-reading tool.
   * Enforcement is per-tool, not per-repository, so a new fabfiles tool added to a scoped surface
   * without this handling would silently read unscoped.
   */
  kbScope?: KbScope;
  /**
   * True when this session's attached corpus is entirely PERSONAL - nothing belonging to a data
   * lake the caller can reach (see ChatCompletionProcess.personalCorpusOnly). The knowledge tools
   * then search WITHOUT their lake arms, so a notebook about its own uploads stops grounding on an
   * unrelated product's lake.
   *
   * Deliberately a flag and NOT a file-id scope. Routing it through `kbScope` made the attached ids
   * the sole authority (`restrictToFileIds` + `skipOwnership`, no owner/shared expansion), which
   * suppressed the lakes AND the rest of the caller's own library - so a user who attached one file
   * could no longer find anything in the other fifty they own. Suppressing the lake arms is the
   * whole of the fix; narrowing to the attachments was collateral.
   *
   * Distinct from `kbScope` for the same reason: that one is a hard, fail-closed agent restriction
   * where an empty list reads NOTHING, and this is a corpus-shaping hint on an ordinary session.
   */
  suppressLakeArms?: boolean;
  /**
   * The session's lake scope (`session.retrievalTags`). Narrows the knowledge tools' owner-wide lake
   * access to the lake(s) this session is FOR, so a session created for one lake stops searching
   * every lake its owner can reach. Purely subtractive - see narrowLakeAccessToSession, which also
   * documents why the prefix buckets are filtered rather than rebuilt. Absent = unscoped; EMPTY is
   * decided by the sidecar below, not by this field. File-access scoping only - NOT the reader
   * opt-in arm's consent input; see sessionReaderConsentDatalakeTags for that.
   */
  sessionRetrievalTags?: string[];
  /**
   * Owner-vetted copy of `sessionRetrievalTags` - the reader's consent for the lake-prompt READER
   * OPT-IN arm (see getAccessibleDataLakePrompts), which widens prompt-injection trust but never
   * file access. Deliberately a SEPARATE field from `sessionRetrievalTags` rather than a reuse of
   * it: that one must stay populated for a non-owner request (a share, a teammate reply) so
   * retrieval scoping keeps working, while consent must NOT - a request acting on someone else's
   * session must not inherit the owner's consent to inject that lake's prompt. Populated only when
   * the acting principal IS the session owner (see vetReaderConsentDatalakeTags); absent otherwise,
   * which is what keeps the opt-in arm from firing.
   */
  sessionReaderConsentDatalakeTags?: string[];
  /**
   * `session.lakeScopeExplicit` - the sidecar that makes an EMPTY `sessionRetrievalTags` above
   * mean "grounds on no lake" rather than "expressed no lake opinion". Without it the two are the
   * same value here and the tools fall back to the caller's whole owner-wide lake access, which is
   * the opposite of what the session asked for. See sessionGroundsOnNoLake, which
   * resolveSessionLakeAccess consults before the narrowing. Travels WITH `sessionRetrievalTags`:
   * a surface that forwards one and not the other re-creates exactly that ambiguity.
   */
  sessionLakeScopeExplicit?: boolean;
  /**
   * The "+ My files" chip resolved by libraryFlagForScope(session) (common), NOT the raw
   * `session.includeLibraryFiles`: passing the raw field skips the Data-Lakes-off override. Read only
   * through sessionExcludesLibrary (resolveSessionLakeAccess.ts), which defaults unset per session.
   */
  sessionIncludeLibraryFiles?: boolean;
  /**
   * Per-session overrides of the knowledge-base tools' per-completion call caps (the session's
   * `kbMaxSearches` / `kbMaxRetrieves`). Unset or out of bounds falls back to the tool default.
   */
  sessionKbMaxSearches?: number;
  sessionKbMaxRetrieves?: number;
  /**
   * Every file the user attached to this turn or session (session knowledge, session files,
   * message files), inlined or not. With the library off it is the only way a non-lake file is
   * still retrievable by id - see knowledgeBaseRetrieve.
   */
  attachedFileIds?: string[];
  /**
   * Lake ids this session was pre-authorized for at session-create time (a manager admitted to a
   * lake they can manage but are not a member of - see canManageLake, checked once at
   * pages/api/v1/sessions/index.ts, never re-derived here). Unioned into the resolved lake access
   * set BEFORE narrowLakeAccessToSession runs (see unionPreauthorizedLakeAccess) so the lake's
   * files and prompt become reachable for exactly this session. Absent/empty = no widening - the
   * ordinary case for every session that isn't a maintainer's admitted test session.
   *
   * Vetted against the request's authenticated principal at the point this field is populated
   * (ChatCompletionProcess, agentExecutor); a worker path with no authenticated principal (a
   * scheduled/proactive job) must leave this unset even when the session itself carries the
   * field, since there is no principal to vet it against.
   */
  sessionPreauthorizedLakeIds?: string[];
  /**
   * Lake ids the caller follows (resolveFollowedLakeIds), resolved once per turn. Present only
   * while EnableLakeFollow is on; absent filters nothing. A session naming no lake then skips the
   * public lakes the caller does not follow (dropUnfollowedPublic); a session naming one is unaffected.
   */
  followedLakeIds?: string[];
  /**
   * FabFile ids attached to THIS session whose text was actually delivered into this turn's
   * prompt (the `sessionKnowledgeIds` subset that is both NOT deferred to retrieval and NOT
   * silently dropped by `processFabFilesServer` - see `buildDataSources`'s
   * `actuallyInlinedKnowledgeIds`). The knowledge tools use this to tell a caller "that file's
   * content is already above" without lying about a deferred OR undeliverable (audio,
   * unserveable image, unsupported/corrupted file) attachment. The agent executor populates this
   * too (see `agentExecutor.attachmentContent.ts`); absent/empty on surfaces that inline nothing.
   */
  inlinedAttachmentIds?: string[];
  /**
   * Subset of `inlinedAttachmentIds` whose ENTIRE content is in the prompt - excludes a cosine
   * excerpt or a raw-content read truncated to fit the token budget (see `buildDataSources`'s
   * `fullyInlinedAttachmentIds`). A file can be in `inlinedAttachmentIds` but NOT here, meaning
   * only part of it reached the prompt; only THIS set is safe to tell a caller "you already have
   * everything, no need to search/retrieve further" (#1163 review: that claim was being made for
   * a merely-inlined, possibly-partial file).
   */
  fullyInlinedAttachmentIds?: string[];
  storage: Pick<BaseStorage, 'upload' | 'getSignedUrl' | 'getPublicUrl'>;
  imageGenerateStorage: Pick<BaseStorage, 'upload' | 'getSignedUrl' | 'getPublicUrl'>;
  statusUpdate: (q: Partial<IChatHistoryItemDocument>, status?: string) => Promise<void>;
  /**
   * Give `citables` their numbers in the turn's shared [N] sequence before the tool writes its
   * output, and merge them into the turn. Returns one stamped copy per input, in input order
   * (`metadata.citationIndex` is the number to label that result with), or undefined when the turn
   * is not numbered; the tool then labels its results locally. Send the returned copies through
   * statusUpdate as usual. Absent outside indexed-citation chat sessions. See
   * citationNumbering.ts.
   */
  numberCitables?: (citables: CitableSource[]) => CitableSource[] | undefined;
  onStart?: (toolName: string, data: unknown) => Promise<void>;
  onFinish?: (toolName: string, data: unknown) => Promise<void>;
  llm: Pick<ICompletionBackend, 'complete'>;
  model?: string; // User's selected model for the current quest
  /**
   * Per-turn mutable reference to the model actually serving the turn. The completion loop
   * reassigns `.current` on every fallback hop while tools stay built, so read it at call time
   * and never capture it at build time. Absent on hosts that do not run the fallback loop.
   */
  servingModel?: { current: ModelInfo };
  /**
   * Model catalog for the current request, used to resolve provider + COGS pricing when a
   * tool records its own operational llm.complete spend (see recordToolOperationalUsage).
   * Present on the chat/agent path (from precomputed models); absent on lean harnesses,
   * where cost degrades to 0 but the usage event is still written.
   */
  availableModels?: ModelInfo[];
  /**
   * Optional sink for tool-internal LLM spend. Invoked by recordToolOperationalUsage
   * after a tool's own `llm.complete()` call so a billing host (the agent executor)
   * can fold nested generation into iteration billing instead of charging it at zero
   * (#630). Absent on hosts that don't fold nested tool spend into a customer charge -
   * e.g. the chat path, which records tool COGS as analytics-only operational usage and
   * leaves this unset (its up-front credit enforcement covers only image_generation /
   * edit_image, not the text-gen tools this callback measures).
   *
   * Must not throw: recordToolOperationalUsage invokes it inside its best-effort
   * try/catch, so a throwing callback is swallowed AND drops the subsequent analytics
   * write. Keep implementations pure arithmetic (see agentExecutor's addToolUsage).
   */
  onToolLlmUsage?: (usage: ToolLlmUsage) => void;
  /** Maps a restricted-tier substitute id to the id recorded in usage events; absent on normal turns. */
  toLedgerModel?: (id: string) => string;
  /** Turn-scoped memo of the operational billing decision, set alongside `db.operationalBilling`. */
  operationalBillingCheck?: OperationalBillingCheck;
  /**
   * Runs one typed decision through the host's shared runner, so a `decide` call bills, retries
   * and normalizes exactly as POST /api/v1/decisions does. Injected because that runner's credit
   * hold lives in the app tier, which b4m-core cannot import. Absent (a lean harness, or a
   * deployment with no decision provider) means the tool refuses rather than answering un-billed.
   */
  decide?: DecideToolFn;
  /** Told when a tool call used a counted feature successfully. Call it through reportFeatureUsed. */
  onFeatureUsed?: OnFeatureUsed;
  /**
   * The signed-in user's Slack read access for the Slack tools (search_messages, read_message,
   * read_thread, find_user), bound to their own Slack user token. Injected because the Slack client
   * and the token store live in the app tier. Hosts set it only on a `session` turn whose Slack
   * link is `connected` (resolveSlackAssistant in server-utils); absent, those tools are not
   * offered (buildSharedTools) and refuse if called.
   */
  slackAssistant?: SlackAssistantBackend;
  imageProcessorLambdaName?: string; // Lambda function name for image processing (edit_image, image_generation)
  /**
   * List of allowed directories for file operations.
   * Primary working directory (cwd) is always implicitly included.
   * Additional directories can be added via --add-dir or /add-dir.
   */
  allowedDirectories?: string[];
  /** Optional code minifier for `file_read`'s opt-in `minified` mode. See CodeMinifier. */
  codeMinifier?: CodeMinifier;
  /**
   * Cancellation signal for the turn that invoked this tool, for tools that run their own
   * `llm.complete()` (deep_research, blog_draft, edit_file, jupyter_notebook, ...). Pass the
   * result as `abortSignal` on those sub-calls, or pressing Stop settles the chat turn while
   * the tool's nested generation keeps billing until the provider finishes on its own.
   *
   * A getter, not an `AbortSignal`: tools are built before the turn's AbortController exists
   * (ChatCompletionProcess builds tools during `tool_setup` and only creates the controller
   * once it is about to call the model), so a captured value would be a permanent `undefined`.
   * Hosts supply a closure over a mutable holder they fill in later - the shape the
   * delegate_to_agent / coordinate_task path already uses.
   *
   * IT CAN RETURN UNDEFINED EVEN WHEN THE HOST PASSED A GETTER, so treat a missing signal as
   * normal rather than as a bug. Two cases:
   *   - the host wires no controller at all (see below);
   *   - the holder is not filled yet (a tool somehow invoked during tool setup);
   *
   * Absent entirely on hosts with no per-turn controller to hand over - the top-level
   * agent-executor loop, which cancels via a polled `AgentExecution` abort flag rather than an
   * AbortSignal, and the headless deep-agent runner. Those paths get nothing until they grow a
   * controller of their own; the dispatched-subagent path already has one and passes it.
   */
  getAbortSignal?: () => AbortSignal | undefined;
}

export interface ToolDefinition {
  name: string;
  /**
   * The artifact MIME type this tool's results carry, matching its `<artifact type="...">`
   * exactly (e.g. `text/html`). Lets a tool supplied at runtime through `externalTools` emit
   * an artifact; without it the markup is stripped. Built-ins are pinned in common
   * TOOL_ARTIFACT_EMITTERS instead, which wins on a name clash (see resolveToolArtifactType).
   */
  artifactType?: string;
  implementation: (context: Omit<ToolContext, 'config'>, config: unknown) => ICompletionOptionTools;
}
