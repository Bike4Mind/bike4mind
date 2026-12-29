import {
  EXTERNAL_SHARING_BLOCKED,
  EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
  organizationSharingPolicy,
} from '@bike4mind/common';
import { organizationRepository, Project, Session } from '@bike4mind/database';
import { artifactService } from '@bike4mind/services';
import { ARTIFACT_DB, hideArtifactDenial } from '../artifacts/artifactAccess';
import { assertNoTemporarySession } from '../sessions/temporarySessionGuard';
import { isValidObjectId } from '../utils/objectId';
import { ForbiddenError, NotFoundError, UnprocessableEntityError } from '../utils/errors';
import { cleanOrgArtifactHtml, OrgArtifactTooComplexError, type CleanOrgArtifactHtml } from './orgArtifactHtml';

/** An image-heavy page barely compresses, and it has to fit in one response of about 6 MB. */
const ORG_ARTIFACT_MAX_BYTES = 5_000_000;

export type OrgArtifactSource = { artifactId: string; version?: number };

/** All a copy takes from the original. Nothing here says which artifact, chat or project it came from. */
export type OrgArtifactSourceContent = CleanOrgArtifactHtml & { title: string; contentSize: number };

/**
 * Read and clean the caller's own artifact for an organization. Every check runs on every share, update
 * and preview, so a change to the original's ownership or to a sharing policy takes effect at once.
 */
export async function readOrgArtifactSource(
  user: { id: string },
  { artifactId, version }: OrgArtifactSource,
  targetOrganizationId: string
): Promise<OrgArtifactSourceContent> {
  const result = await hideArtifactDenial(
    artifactService.get(
      user.id,
      { id: artifactId, includeContent: true, includeVersions: false, version },
      { db: ARTIFACT_DB }
    )
  );
  if (result.access !== 'owner') throw new NotFoundError('Artifact not found');
  const { artifact } = result;
  if (artifact.type !== 'html') {
    throw new UnprocessableEntityError('Only HTML artifacts can be shared for now.');
  }
  await assertNoTemporarySession([artifact.sessionId], 'share');
  await assertSourceOrganizationsAllow(artifact, targetOrganizationId);

  const content = result.content?.content;
  if (!content) throw new UnprocessableEntityError('This version has no content to share.');
  const cleaned = refusingTooComplex(() => cleanOrgArtifactHtml(content));
  const contentSize = Buffer.byteLength(cleaned.html, 'utf8');
  if (contentSize > ORG_ARTIFACT_MAX_BYTES) {
    throw new UnprocessableEntityError('This artifact is too large to share. The limit is 5 MB.');
  }
  return { ...cleaned, title: artifact.title, contentSize };
}

/** Answers a page past the cleaner's limits with its reason, not as a server error. */
export function refusingTooComplex<T>(clean: () => T): T {
  try {
    return clean();
  } catch (error) {
    if (error instanceof OrgArtifactTooComplexError) throw new UnprocessableEntityError(error.message);
    throw error;
  }
}

type SourceLocation = { organizationId?: string | null; sessionId?: string | null; projectId?: string | null };

/**
 * Same sources as publicationOrganizationIds in apps/client/server/services/publish/organizationPolicy.ts,
 * and also a deleted chat or project: deleting it does not change whose content this is.
 */
async function sourceOrganizationIds({ organizationId, sessionId, projectId }: SourceLocation): Promise<Set<string>> {
  const ids = new Set<string>();
  const add = (id?: string | null) => {
    if (id) ids.add(String(id));
  };
  add(organizationId);
  if (isValidObjectId(sessionId)) {
    const session = await Session.findOne({ _id: sessionId }).setOptions({ includeDeleted: true });
    add(session?.organizationId);
    // Stored references can differ in case from the id.
    const projects = await Project.find({ sessionIds: new RegExp(`^${sessionId}$`, 'i') }).setOptions({
      includeDeleted: true,
    });
    for (const project of projects) add(project.organizationId);
  }
  if (isValidObjectId(projectId)) {
    add((await Project.findOne({ _id: projectId }).setOptions({ includeDeleted: true }))?.organizationId);
  }
  return ids;
}

/**
 * Another organization's content may only be copied out if that organization allows external sharing. The
 * copy is open to people who join later, so its allowed domains cannot be checked person by person.
 */
async function assertSourceOrganizationsAllow(source: SourceLocation, targetOrganizationId: string): Promise<void> {
  for (const id of await sourceOrganizationIds(source)) {
    if (id === targetOrganizationId) continue;
    const organization = await organizationRepository.findById(id);
    if (!organization) throw new ForbiddenError('The content organization is unavailable.');
    if (!organizationSharingPolicy(organization).allowExternalSharing) {
      throw new ForbiddenError(EXTERNAL_SHARING_BLOCKED, { errorCode: EXTERNAL_SHARING_BLOCKED_ERROR_CODE });
    }
  }
}
