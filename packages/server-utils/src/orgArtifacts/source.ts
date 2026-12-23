import {
  EXTERNAL_SHARING_BLOCKED,
  EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
  organizationSharingPolicy,
} from '@bike4mind/common';
import { organizationRepository, projectRepository, sessionRepository } from '@bike4mind/database';
import { artifactService } from '@bike4mind/services';
import { ARTIFACT_DB, hideArtifactDenial } from '../artifacts/artifactAccess';
import { assertNoTemporarySession } from '../sessions/temporarySessionGuard';
import { ForbiddenError, NotFoundError, UnprocessableEntityError } from '../utils/errors';
import { cleanOrgArtifactHtml, OrgArtifactTooComplexError, type CleanOrgArtifactHtml } from './orgArtifactHtml';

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
  const cleaned = cleanForSharing(content);
  return { ...cleaned, title: artifact.title, contentSize: Buffer.byteLength(cleaned.html, 'utf8') };
}

function cleanForSharing(content: string): CleanOrgArtifactHtml {
  try {
    return cleanOrgArtifactHtml(content);
  } catch (error) {
    if (error instanceof OrgArtifactTooComplexError) throw new UnprocessableEntityError(error.message);
    throw error;
  }
}

type SourceLocation = { organizationId?: string | null; sessionId?: string | null; projectId?: string | null };

/** Same sources as publicationOrganizationIds in apps/client/server/services/publish/organizationPolicy.ts. */
async function sourceOrganizationIds({ organizationId, sessionId, projectId }: SourceLocation): Promise<Set<string>> {
  const ids = new Set<string>();
  const add = (id?: string | null) => {
    if (id) ids.add(String(id));
  };
  add(organizationId);
  if (sessionId) {
    add((await sessionRepository.findById(sessionId))?.organizationId);
    for (const project of await projectRepository.findAllBySessionId(sessionId)) add(project.organizationId);
  }
  if (projectId) add((await projectRepository.findById(projectId))?.organizationId);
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
