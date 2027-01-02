import { Logger } from '@bike4mind/observability';
import { updateShareableFiles } from '../projectService';
import { AttachableItem, canAttachToProject } from '../projectService/attachGate';
import { canonicalId, mergeIds, usableSessionIds } from '../utils/objectIds';
import {
  ICacheRepository,
  IFabFileRepository,
  IProjectRepository,
  isImageServeable,
  ISessionDocument,
  ISessionRepository,
  IUserDocument,
  SessionUpdateRequestSchema,
  NotFoundError,
  secureParameters,
} from '@bike4mind/common';
import { sessionGroundsOnNoLake } from '../dataLakeService/narrowLakeAccessToSession';
import { deriveRetrievalTagsFromFiles, type DeriveRetrievalTagsAdapters } from './deriveRetrievalTags';
import { resolveLakeScopeForcedRetrieval } from './resolveLakeScopeForcedRetrieval';
import { checkKnowledgeIdAccess, type FilterAccessibleKnowledgeIdsAdapters } from './filterAccessibleKnowledgeIds';
import { BaseStorage } from '@bike4mind/fab-pipeline/storage';
import { getCachedSignedUrl } from '@bike4mind/utils/cachedSignedUrl';
import uniq from 'lodash/uniq.js';
import { z } from 'zod';

// `id` is service-internal addressing, not a field the public PUT request body carries
// (it comes from the URL path there) - extend rather than fold it into the shared schema.
const updateSessionParamtersSchema = SessionUpdateRequestSchema.extend({
  id: z.string(),
});

type UpdateSessionParameters = z.infer<typeof updateSessionParamtersSchema>;

/**
 * Compile-time guard for the manage-but-not-member admission, mirroring the one in
 * sessionService/create.ts. `preauthorizedLakeIds` must never become an `updateSession` input: it is
 * set once at session-create after the route's own `canManageLake` check, and a session update must
 * not be able to grant or alter it. Adding the key to `SessionUpdateRequestSchema` resolves the
 * argument to `false` and fails the build.
 *
 * This lives here rather than as a `@ts-expect-error` in update.test.ts because tsconfig.json
 * excludes test files, so an assertion in one is in no typecheck program and can never fail.
 */
type AssertTrue<T extends true> = T;
export type UpdateSessionParametersOmitPreauthorizedLakeIds = AssertTrue<
  'preauthorizedLakeIds' extends keyof UpdateSessionParameters ? false : true
>;

interface UpdateSessionAdapters {
  db: {
    sessions: ISessionRepository;
    projects: IProjectRepository;
    fabFiles: IFabFileRepository;
    caches: ICacheRepository;
  };
  storage: BaseStorage;
  /** Optional so existing callers compile; without it a failed derivation is silent. */
  logger?: Logger;
  /** Lets the lake-tag derivation see lake-membership files - see DeriveRetrievalTagsAdapters. */
  resolveLakeAccess?: DeriveRetrievalTagsAdapters['resolveLakeAccess'];
  /** Lets an added lake-only file pass the access check - see filterAccessibleKnowledgeIds. */
  resolveAttachmentLakeAccess?: FilterAccessibleKnowledgeIdsAdapters['resolveAttachmentLakeAccess'];
}

export interface UpdateSessionOptions {
  /** False for a pin the owner did not choose themselves. Never from a request body. */
  markOwnerPins?: boolean;
}

export const updateSession = async (
  user: IUserDocument,
  parameters: UpdateSessionParameters,
  adapters: UpdateSessionAdapters,
  { markOwnerPins = true }: UpdateSessionOptions = {}
) => {
  const { db } = adapters;
  const {
    knowledgeIds: requestedIds,
    artifactIds,
    name,
    id,
    tags,
    lastUsedModel,
    forceKnowledgeRetrieval,
    propagateToProjects,
    lakeScope,
    includeLibraryFiles,
    promptCacheTtl,
    knowledgeIdsMode,
  } = secureParameters(parameters, updateSessionParamtersSchema);

  // Whether this request SPEAKS about the lake scope at all - `[]` and `null` are both statements,
  // so presence has to be tested rather than truthiness.
  const lakeScopeRequested = lakeScope !== undefined;

  // Dropped, not rejected - a rename PUTs the whole session, so see usableSessionIds.
  const logger = adapters.logger ?? Logger.globalInstance;
  const usableIds = requestedIds && usableSessionIds(requestedIds, 'knowledge', logger);

  const session = await db.sessions.shareable.findUpdateAccessById(user, id);

  if (!session) {
    throw new NotFoundError('Session not found');
  }

  // Both modes write a delta atomically ($addToSet / $pull), so a caller holding a stale copy of the
  // list cannot undo a concurrent attach or detach.
  const addOnly = knowledgeIdsMode === 'add';
  const removeOnly = knowledgeIdsMode === 'remove';

  // Propagate only what this write ADDS, never the whole list.
  //
  // Propagating the full list makes the propagateToProjects flag leak across writes: a
  // file added earlier with propagation off gets pushed into the project by the next
  // write that happens to have it on, and a removal - which sends the surviving files -
  // propagates all of them. Since project.fileIds is append-only and additive, the
  // delta is the only set that ever needs propagating anyway.
  //
  // Keyed on the ADDED set rather than "the list changed" for a second reason too: a rename PUTs
  // the whole stored list back, and dropping an unusable id from it makes the incoming list differ
  // from the stored one on EVERY such write. A changed-list test would then fire on a rename.
  const alreadyKnown = new Set((session.knowledgeIds ?? []).map(canonicalId));
  const requestedAdded = removeOnly ? [] : (usableIds?.filter(id => !alreadyKnown.has(canonicalId(id))) ?? []);
  // Only the added ids are access-checked, so a rename can never drop a stored file.
  const { kept: addedFileIds, verified } = await checkKnowledgeIdAccess(user, requestedAdded, adapters);
  const refused = new Set(requestedAdded.filter(id => !addedFileIds.includes(id)));
  const knowledgeIds = addOnly
    ? // The stored list is filtered too: the lake derivation casts these to ObjectIds. mergeIds skips
      // an addition already present ignoring hex case, so a stale read cannot append a second spelling.
      usableIds && mergeIds(usableSessionIds(session.knowledgeIds ?? [], 'knowledge', logger), addedFileIds)
    : usableIds?.filter(id => !refused.has(id));

  // Persist ONLY the fields this request changed, as a plain partial keyed by id.
  // findUpdateAccessById returns a hydrated mongoose doc, and passing it straight to
  // db.sessions.update($set of the whole thing) reverted any owner share revocation,
  // visibility change or soft-delete that landed during this handler's window (the read
  // authorizes a sharee; a lake derivation and signed-URL pre-warm can run before the write).
  const update: Partial<ISessionDocument> & { id: string } = { id };
  if (name) update.name = name;

  // Re-derive the lake scope whenever a file is ATTACHED. Deriving only at CREATE left the most
  // ordinary way a user reaches a lake completely unscoped: attaching a lake file to an
  // already-open notebook goes through here, and an empty `retrievalTags` is not a narrow scope -
  // the search's tag clause is skipped entirely and retrieval falls through to every lake the
  // caller can reach. Only ever ADDS a derived scope; an explicitly-set one is left alone.
  //
  // Additions, not any change: a removal cannot bring a new lake into the attached set, and a
  // write that adds nothing (a rename, a tag edit) must not acquire a scope as a side effect.
  // Derives from the whole surviving list, since the scope describes the attached set, not the
  // delta.
  // An explicit lake scope blocks derivation even when it selected NO lake - otherwise attaching a
  // lake file would hand a scope back to a user who had deliberately cleared it. That holds for a
  // scope set by THIS request too, not only a stored one: the picker persists its selection and
  // the workbench persists its files through the same PUT, so a single write can carry both and
  // the derived scope would silently overwrite the one the user just chose.
  if (
    knowledgeIds &&
    addedFileIds.length > 0 &&
    !lakeScopeRequested &&
    !session.retrievalTags?.length &&
    !sessionGroundsOnNoLake(session.retrievalTags, session.lakeScopeExplicit)
  ) {
    const derived = await deriveRetrievalTagsFromFiles(user, knowledgeIds, {
      db: { fabFiles: db.fabFiles },
      logger: adapters.logger,
      resolveLakeAccess: adapters.resolveLakeAccess,
    });
    if (derived.length > 0) update.retrievalTags = derived;
  }

  if (knowledgeIds && !addOnly && !removeOnly) update.knowledgeIds = knowledgeIds;
  if (artifactIds) update.artifactIds = artifactIds;
  if (tags) update.tags = tags;
  if (lastUsedModel) update.lastUsedModel = lastUsedModel;
  // Explicit undefined check (not `|| session.x`) so toggling OFF (false) actually persists.
  if (forceKnowledgeRetrieval !== undefined) {
    update.forceKnowledgeRetrieval = forceKnowledgeRetrieval;
  }
  if (includeLibraryFiles !== undefined) {
    update.includeLibraryFiles = includeLibraryFiles;
  }
  if (promptCacheTtl !== undefined) {
    update.promptCacheTtl = promptCacheTtl;
  }
  // The stored pair is always written together, never one half: `lakeScopeExplicit` is the only
  // thing separating "grounds on no lake" from "never chose", and leaving a stale flag beside a
  // fresh list inverts the meaning of an empty one. `null` is the caller's way to spell the
  // second state, since `[]` is already spoken for by the first (see SessionUpdateRequestSchema).
  if (lakeScopeRequested) {
    update.retrievalTags = lakeScope ?? [];
    update.lakeScopeExplicit = lakeScope !== null;
    // A pick implies forced retrieval only on a session that never named one, matching create; a
    // value the session already carries is its owner's own setting - including an explicit opt-out,
    // which this must not silently reverse - and a value sent in this request always wins (written
    // just above).
    if (forceKnowledgeRetrieval === undefined && session.forceKnowledgeRetrieval === undefined) {
      const forced = resolveLakeScopeForcedRetrieval({
        forceKnowledgeRetrieval,
        retrievalTags: update.retrievalTags,
        lakeScopeExplicit: update.lakeScopeExplicit,
      });
      if (forced !== undefined) update.forceKnowledgeRetrieval = forced;
    }
  }
  update.lastUpdated = new Date();

  // The read above authorizes; the write re-checks, since a share revocation or soft-delete can land
  // during lake derivation. Same arms as findUpdateAccessById (global write off).
  let updated: ISessionDocument | null;
  if (addOnly) {
    updated = await db.sessions.addKnowledgeIdsWithUpdateAccess(user, update, addedFileIds, {
      ownerPinnedFileIds: markOwnerPins && session.userId === user.id ? verified : [],
    });
  } else if (removeOnly) {
    // From the raw request, so an unusable stored id can be detached too, plus the stored spelling of
    // each: a row can hold an id in the other hex case, which $pull would not match.
    const requested = new Set((requestedIds ?? []).map(canonicalId));
    const storedSpellings = (session.knowledgeIds ?? []).filter(id => requested.has(canonicalId(id)));
    updated = await db.sessions.removeKnowledgeIdsWithUpdateAccess(
      user,
      update,
      uniq([...(requestedIds ?? []), ...storedSpellings])
    );
  } else {
    updated = await db.sessions.updateWithUpdateAccess(user, update);
  }
  if (!updated) {
    throw new NotFoundError('Session not found');
  }

  // Only after the gated write, so a caller revoked mid-request grants no project member these files.
  if (addedFileIds.length > 0 && propagateToProjects !== false) {
    await addFilesToProjects(user, { session, fileIds: addedFileIds }, adapters);
  }

  return updated;
};

const addFilesToProjects = async (
  user: IUserDocument,
  params: {
    session: ISessionDocument;
    fileIds: string[];
  },
  adapters: UpdateSessionAdapters
) => {
  const { session } = params;
  let { fileIds } = params;
  const { db, storage } = adapters;
  const projects = await db.projects.findAllBySessionId(session.id);

  // Access-check before granting. findAllByIds has no ACL, and updateShareableFiles
  // below grants every project member read+update on whatever it is handed - so an
  // unchecked id here lets a caller PUT someone else's fileId into their own session
  // and share it with their project. The sibling path (projectService/addFiles) has
  // always resolved through `shareable`; this one did not.
  //
  // Filters rather than throwing, unlike that sibling: a session's knowledgeIds can
  // legitimately contain a global/system file that the shareable filter does not return
  // for this user, and failing the whole session write on one such id would be a
  // regression. Skipping it grants nothing, which is the property that matters.
  const files = await db.fabFiles.shareable.findAllAccessibleByIds(user, fileIds);
  if (files.length !== fileIds.length) {
    const accessible = new Set(files.map(f => f.id));
    const refused = fileIds.filter(id => !accessible.has(id));
    Logger.globalInstance.warn(
      `addFilesToProjects: refusing to share ${refused.length} file(s) not accessible to user ${user.id}: ` +
        `${refused.join(', ')}`
    );
    fileIds = fileIds.filter(id => accessible.has(id));
    if (fileIds.length === 0) return;
  }

  // Hydrate the signed-URL cache for all files to speed up llm context retrieval.
  //
  // This pre-warm bypasses generateSignedUrl's moderation gate: it must not mint
  // (and cache, under `cachedSignedUrl:<filePath>`) a signed URL for a held/blocked uploaded
  // image. Skipping it here means the image simply has no pre-warmed cache entry, which is
  // correct since it must not be servable.
  await Promise.all(
    files.map(async file => {
      if (file.filePath && isImageServeable(file)) {
        try {
          await getCachedSignedUrl(file.filePath, storage, db);
        } catch (error) {
          // Log error but continue processing other files
          Logger.globalInstance.error(`Failed to cache signed URL for file ${file.id}:`, error);
        }
      }
    })
  );

  for (const project of projects) {
    // Attaching shares a file with every member, so a file this caller can only read stays out of
    // the project (attachGate.ts); it is still added to the session itself.
    const attachable = files.filter(file =>
      canAttachToProject(file as unknown as AttachableItem, user, project.fileIds)
    );
    if (attachable.length < files.length) {
      const kept = new Set(attachable.map(file => file.id));
      const skipped = files.filter(file => !kept.has(file.id)).map(file => file.id);
      Logger.globalInstance.warn(
        `addFilesToProjects: not attaching ${skipped.length} file(s) user ${user.id} cannot share to project ` +
          `${project.id}: ${skipped.join(', ')}`
      );
    }
    if (attachable.length === 0) continue;
    project.fileIds = uniq([...project.fileIds, ...attachable.map(file => file.id)]);

    await updateShareableFiles(user, { project, files: attachable }, adapters);

    await db.projects.update({ id: project.id, fileIds: project.fileIds });
  }
};
