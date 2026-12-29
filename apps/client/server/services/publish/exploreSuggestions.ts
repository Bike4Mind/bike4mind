import {
  EXPLORE_SUGGESTIONS_MAX,
  EXPLORE_SUGGESTION_TYPES,
  ExploreEvents,
  type ExploreSuggestion,
  type ExploreSuggestionAction,
  type ExploreSuggestionAnswer,
  type ExploreSuggestionReview,
  type IArtifactDocument,
} from '@bike4mind/common';
import { Artifact } from '@bike4mind/database/models/content/ArtifactModel';
import { ArtifactContent } from '@bike4mind/database/models/content/ArtifactContentModel';
import { exploreSuggestionStateRepository } from '@bike4mind/database/models/content/ExploreSuggestionStateModel';
import { Project } from '@bike4mind/database/models/content/ProjectModel';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { Session } from '@bike4mind/database/models/auth/SessionModel';
import { anyTemporarySession } from '@bike4mind/server-utils/sessions/temporarySessionGuard';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { logEventSafe } from '@bike4mind/server-utils/utils/analyticsLog';
import { codeImportDependencies } from '@client/app/utils/importStatements';
import { groupReactArtifacts } from '@client/app/utils/reactArtifactGroup';
import { reactPublishFiles } from '@client/app/utils/reactArtifactPublish';
import { readPointedContent } from '@server/artifacts/supersededSave';
import { currentAudience } from './exploreMyPages';

const DAY_MS = 86_400_000;
/** Starting values, to be tuned from the Explore report. */
const MIN_VERSIONS = 3;
const WORKED_ON_WITHIN_DAYS = 90;
const UNCHANGED_FOR_DAYS = 1;
/** The most saved artifacts are looked at closely in batches of this size, until enough can be suggested. */
const CANDIDATE_BATCH = 30;
/** Bounds the work for an account whose artifacts are nearly all shared or published already. */
const MAX_CANDIDATE_BATCHES = 10;
/** How many other React artifacts of the same chat are looked through for the files an app imports. */
const SIBLING_LIMIT = 50;

type Candidate = Pick<IArtifactDocument, 'id' | 'title' | 'sessionId' | 'identifier'> & {
  type: ExploreSuggestion['type'];
  updatedAt: Date;
};
const CANDIDATE_FIELDS = 'id type title sessionId identifier updatedAt';

/** The caller's own private, personal, unshared and unpublished HTML and React artifacts. */
function ownPrivateArtifactFilter(userId: string): Record<string, unknown> {
  const nobodyElse = { $not: { $elemMatch: { $ne: userId } } };
  return {
    userId,
    deletedAt: null,
    type: { $in: EXPLORE_SUGGESTION_TYPES },
    status: { $nin: ['published', 'archived', 'deleted'] },
    visibility: 'private',
    retentionMode: { $ne: 'temporary' },
    organizationId: { $in: [null, ''] },
    projectId: { $in: [null, ''] },
    publishedAt: null,
    'permissions.isPublic': { $ne: true },
    'permissions.canRead': nobodyElse,
    'permissions.canWrite': nobodyElse,
    'permissions.canDelete': nobodyElse,
    // The number a save was given is never below the number of saved versions, so this drops nothing early.
    version: { $gte: MIN_VERSIONS },
  };
}

/** Chats that make their artifacts someone else's too: an organization's, a shared one, or one in a project. */
async function sharedSessionIds(userId: string, sessionIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(sessionIds.filter(id => isValidObjectId(id)).map(id => id.toLowerCase()))];
  if (ids.length === 0) return new Set();
  const [sessions, projects] = await Promise.all([
    Session.find({
      _id: { $in: ids },
      $or: [
        { organizationId: { $nin: [null, ''] } },
        { userId: { $ne: userId } },
        { isGlobalRead: true },
        { isGlobalWrite: true },
        { 'groups.0': { $exists: true } },
        { users: { $elemMatch: { userId: { $ne: userId } } } },
      ],
    })
      .setOptions({ includeDeleted: true })
      .select('_id')
      .lean<Array<{ _id: unknown }>>(),
    // Stored references can be in upper case.
    Project.find({ sessionIds: { $in: ids.flatMap(id => [id, id.toUpperCase()]) } })
      .setOptions({ includeDeleted: true })
      .select('sessionIds')
      .lean<Array<{ sessionIds: string[] }>>(),
  ]);
  return new Set([
    ...sessions.map(({ _id }) => String(_id)),
    ...projects.flatMap(({ sessionIds: inProject }) => inProject.map(id => id.toLowerCase())),
  ]);
}

const fileKey = (sessionId: string, identifier: string) => JSON.stringify([sessionId.toLowerCase(), identifier]);

/** The files that went out inside one of the caller's published React apps, by chat and identifier. */
async function publishedFileKeys(userId: string, artifacts: readonly Candidate[]): Promise<Set<string>> {
  const identifiers = artifacts.flatMap(({ type, identifier }) => (type === 'react' && identifier ? [identifier] : []));
  if (identifiers.length === 0) return new Set();
  const pages = await PublishedArtifact.find({ ownerId: userId, 'source.reactSiblings': { $in: identifiers } })
    .setOptions({ includeDeleted: true })
    .select('source')
    .lean<Array<{ source: { artifactId?: string; reactSiblings?: string[] } }>>();
  const appIds = pages.flatMap(({ source }) => source.artifactId ?? []);
  const apps = await Artifact.find({ userId, id: { $in: appIds } })
    .setOptions({ includeDeleted: true })
    .select('id sessionId')
    .lean<Array<Pick<IArtifactDocument, 'id' | 'sessionId'>>>();
  const chatOf = new Map(apps.map(({ id, sessionId }) => [id, sessionId]));
  return new Set(
    pages.flatMap(({ source }) => {
      const sessionId = chatOf.get(source.artifactId ?? '');
      return sessionId ? (source.reactSiblings ?? []).map(identifier => fileKey(sessionId, identifier)) : [];
    })
  );
}

/** Drops what other people can already reach through its chat, and anything that was ever published. */
async function keepNeverShared(userId: string, artifacts: readonly Candidate[]): Promise<Candidate[]> {
  if (artifacts.length === 0) return [];
  const [shared, published, publishedFiles] = await Promise.all([
    sharedSessionIds(
      userId,
      artifacts.flatMap(({ sessionId }) => (sessionId ? [sessionId] : []))
    ),
    // Unpublished pages stay as deleted rows, so this also finds those.
    PublishedArtifact.distinct('source.artifactId', { 'source.artifactId': { $in: artifacts.map(({ id }) => id) } }),
    publishedFileKeys(userId, artifacts),
  ]);
  const everPublished = new Set(published.map(String));
  return artifacts.filter(
    ({ id, sessionId, identifier }) =>
      !everPublished.has(id) &&
      !(sessionId && shared.has(sessionId.toLowerCase())) &&
      !(sessionId && identifier && publishedFiles.has(fileKey(sessionId, identifier)))
  );
}

/**
 * How many times each artifact's content changed from one saved version to the next. `Artifact.version` is an
 * allocated number: it also grows for a save with the same content and for one that lost a race.
 */
async function countEdits(artifactIds: readonly string[]): Promise<Map<string, number>> {
  const versions = await ArtifactContent.find({ artifactId: { $in: artifactIds } })
    .sort({ artifactId: 1, version: 1 })
    .select('artifactId contentHash')
    .lean<Array<{ artifactId: string; contentHash: string }>>();
  const edits = new Map<string, number>();
  versions.forEach(({ artifactId, contentHash }, index) => {
    const before = versions[index - 1];
    const changed = before?.artifactId === artifactId && before.contentHash !== contentHash;
    edits.set(artifactId, (edits.get(artifactId) ?? 0) + (changed ? 1 : 0));
  });
  return edits;
}

/**
 * What to suggest publishing, most edited first. Dates and version counts only: nothing reads the content.
 * With `artifactId` it answers for that artifact alone, whenever it was last changed: its owner has it open.
 */
export async function listExploreSuggestions(
  userId: string,
  artifactId?: string,
  now: Date = new Date()
): Promise<ExploreSuggestion[]> {
  const state = await exploreSuggestionStateRepository.find(userId);
  if (state?.pausedUntil && state.pausedUntil > now) return [];
  const dismissed = state?.dismissedArtifactIds ?? [];
  if (artifactId && dismissed.includes(artifactId)) return [];

  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const which = artifactId
    ? { id: artifactId }
    : {
        id: { $nin: dismissed },
        updatedAt: { $gte: daysAgo(WORKED_ON_WITHIN_DAYS), $lte: daysAgo(UNCHANGED_FOR_DAYS) },
      };
  const suggested: Array<Candidate & { editCount: number }> = [];
  for (let batch = 0; batch < MAX_CANDIDATE_BATCHES && suggested.length < EXPLORE_SUGGESTIONS_MAX; batch++) {
    const found = await Artifact.find({ ...ownPrivateArtifactFilter(userId), ...which })
      .sort({ version: -1, updatedAt: -1, _id: -1 })
      .skip(batch * CANDIDATE_BATCH)
      .limit(CANDIDATE_BATCH)
      .select(CANDIDATE_FIELDS)
      .lean<Candidate[]>();
    const candidates = await keepNeverShared(userId, found);
    const edits = await countEdits(candidates.map(({ id }) => id));
    suggested.push(
      ...candidates
        .map(candidate => ({ ...candidate, editCount: edits.get(candidate.id) ?? 0 }))
        .filter(({ editCount }) => editCount + 1 >= MIN_VERSIONS)
    );
    if (found.length < CANDIDATE_BATCH) break;
  }

  return suggested
    .sort((a, b) => b.editCount - a.editCount || b.updatedAt.getTime() - a.updatedAt.getTime())
    .slice(0, EXPLORE_SUGGESTIONS_MAX)
    .map(({ id, type, title, editCount }) => ({ artifactId: id, type, title, editCount }));
}

/**
 * The files a React app imports from the other artifacts of its chat, by identifier: the same newest-per-identifier
 * rule a refresh of a published page uses. Null for an app in one file.
 */
async function readImportedFiles(
  userId: string,
  artifact: IArtifactDocument,
  content: string
): Promise<{ files: Record<string, string>; dependencies: string[] } | null> {
  const { sessionId } = artifact;
  if (artifact.type !== 'react' || !sessionId) return null;
  const entry = { type: 'react' as const, identifier: '', title: artifact.title, content, startIndex: 0 };
  // An app with a relative import is grouped even with nothing to import from, so this reads the chat only for those.
  if (groupReactArtifacts([entry]).get(entry)?.role !== 'entry') return null;
  const others = await Artifact.find({
    userId,
    sessionId,
    type: 'react',
    deletedAt: null,
    id: { $ne: artifact.id },
    identifier: { $exists: true, $nin: ['', artifact.identifier ?? ''] },
  })
    .sort({ createdAt: -1 })
    .limit(SIBLING_LIMIT)
    .lean<IArtifactDocument[]>();
  const named = others.reverse().filter(({ identifier }) => identifier);
  const newest = [...new Map(named.map(other => [other.identifier, other])).values()];
  const files = await Promise.all(
    newest.map(async (other, index) => ({
      type: 'react' as const,
      identifier: other.identifier ?? '',
      title: other.title,
      content: (await readPointedContent(userId, other)) ?? '',
      startIndex: index + 1,
    }))
  );
  const role = groupReactArtifacts([entry, ...files.filter(file => file.content.trim())]).get(entry);
  const imported = reactPublishFiles(role);
  return role?.role === 'entry' && imported ? { files: imported, dependencies: role.dependencies } : null;
}

/**
 * The exact version the owner looks over before publishing, and who would find it. Read again right before
 * publishing, so an artifact that changed, was shared or was published meanwhile is noticed. A dismissed one can
 * still be opened: only its owner can ask.
 */
export async function readExploreSuggestion(userId: string, artifactId: string): Promise<ExploreSuggestionReview> {
  const [artifact, audience] = await Promise.all([
    Artifact.findOne({ ...ownPrivateArtifactFilter(userId), id: artifactId }).lean<
      IArtifactDocument & { type: ExploreSuggestion['type'] }
    >(),
    currentAudience(),
  ]);
  if (!artifact) throw new NotFoundError('This artifact cannot be suggested');
  const [kept, content, temporary] = await Promise.all([
    keepNeverShared(userId, [artifact]),
    readPointedContent(userId, artifact),
    anyTemporarySession([artifact.sessionId]),
  ]);
  if (temporary || kept.length === 0 || !content?.trim()) {
    throw new NotFoundError('This artifact cannot be suggested');
  }
  const multiFile = await readImportedFiles(userId, artifact, content);
  const stored = (artifact.metadata as { dependencies?: unknown } | undefined)?.dependencies;
  // As in the panel: a save does not always store the libraries its new imports need.
  const dependencies =
    artifact.type === 'react'
      ? [
          ...(Array.isArray(stored) ? stored.filter(name => typeof name === 'string') : []),
          ...(multiFile?.dependencies ?? []),
          ...codeImportDependencies(content),
        ]
      : [];
  return {
    artifactId: artifact.id,
    type: artifact.type,
    title: artifact.title,
    version: artifact.version,
    content,
    dependencies: [...new Set(dependencies)],
    ...(multiFile && { files: multiFile.files }),
    audience,
  };
}

const recordAnswer = (userId: string, answer: ExploreSuggestionAnswer) =>
  logEventSafe({ type: ExploreEvents.EXPLORE_SUGGESTION_ANSWERED, userId, metadata: { answer } });

/** Stores the owner's answer on the account and counts it for the report, without saying which artifact. */
export async function answerExploreSuggestion(
  userId: string,
  artifactId: string,
  action: ExploreSuggestionAction
): Promise<void> {
  if (!(await Artifact.exists({ id: artifactId, userId }))) throw new NotFoundError('Artifact not found');
  switch (action) {
    case 'dismiss':
      if (await exploreSuggestionStateRepository.dismiss(userId, artifactId)) await recordAnswer(userId, 'dismissed');
      return;
    case 'undo':
      if (await exploreSuggestionStateRepository.undoDismiss(userId, artifactId)) await recordAnswer(userId, 'undone');
      return;
    case 'published':
      // The page itself comes from the publish path; this only counts one that exists.
      if (!(await PublishedArtifact.exists({ 'source.artifactId': artifactId, ownerId: userId, deletedAt: null }))) {
        throw new NotFoundError('This artifact is not published');
      }
      await exploreSuggestionStateRepository.endDismissalRun(userId);
      await recordAnswer(userId, 'published');
  }
}
