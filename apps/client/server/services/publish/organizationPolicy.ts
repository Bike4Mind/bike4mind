import {
  artifactRepository,
  sessionRepository,
  projectRepository,
  fabFileRepository,
  organizationRepository,
  assertOrganizationPublicLink,
} from '@bike4mind/database';
import type { PublishScopeTier } from '@bike4mind/common';

export type PublicationPolicyContext = {
  tier?: PublishScopeTier;
  scopeId?: string;
  source?: { artifactId?: string; sessionId?: string; fabFileId?: string };
  /** The page owner; read only with a credential. */
  ownerId?: string;
  /** Set when the caller used an API key or connector grant (see server/publish/publicationCredential.ts). */
  credential?: PublicationCredential;
};

export type PublicationCredential = { billingOrganizationId: string | null };

export async function publicationOrganizationIds(context: PublicationPolicyContext): Promise<string[]> {
  const ids = new Set<string>();
  if (context.tier === 'organization' && context.scopeId) ids.add(context.scopeId);
  if (context.tier === 'project' && context.scopeId) {
    const project = await projectRepository.findById(context.scopeId);
    if (project?.organizationId) ids.add(project.organizationId);
  }
  const addSessionOrganizations = async (sessionId: string) => {
    const session = await sessionRepository.findById(sessionId);
    if (session?.organizationId) ids.add(session.organizationId);
    for (const project of await projectRepository.findAllBySessionId(sessionId)) {
      if (project.organizationId) ids.add(project.organizationId);
    }
  };
  const source = context.source;
  if (source?.artifactId) {
    const artifact = await artifactRepository.findOne({ id: source.artifactId });
    if (artifact?.organizationId) ids.add(artifact.organizationId);
    if (artifact?.sessionId) {
      await addSessionOrganizations(artifact.sessionId);
    }
    if (artifact?.projectId) {
      const project = await projectRepository.findById(artifact.projectId);
      if (project?.organizationId) ids.add(project.organizationId);
    }
  }
  if (source?.sessionId) await addSessionOrganizations(source.sessionId);
  if (source?.fabFileId) {
    const file = await fabFileRepository.findById(source.fabFileId);
    if (file?.organizationId) ids.add(file.organizationId);
  }
  // A credential publishes without the session UI's org context, so every org the owner belongs to
  // and the key's billing org must allow public links too. Session publishes keep the old set.
  if (context.credential) {
    if (context.ownerId) {
      for (const id of await organizationRepository.findMembershipOrgIds(context.ownerId)) ids.add(id);
    }
    if (context.credential.billingOrganizationId) ids.add(context.credential.billingOrganizationId);
  }
  return [...ids];
}

export async function assertPublicationPublicLink(context: PublicationPolicyContext): Promise<void> {
  for (const id of await publicationOrganizationIds(context)) await assertOrganizationPublicLink(id);
}
