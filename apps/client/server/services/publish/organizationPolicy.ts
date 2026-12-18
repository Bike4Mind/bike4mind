import {
  artifactRepository,
  sessionRepository,
  projectRepository,
  fabFileRepository,
  organizationRepository,
  assertOrganizationPublicLink,
  type McpConfirmationOperation,
} from '@bike4mind/database';
import {
  BadRequestError,
  BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE,
  EXTERNAL_SHARING_BLOCKED,
  EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
  ForbiddenError,
  PUBLIC_SHARING_BLOCKED,
  PUBLIC_SHARING_BLOCKED_ERROR_CODE,
  type ApiKeyExposureCeiling,
  type PublishScopeTier,
} from '@bike4mind/common';
import { MISSING_ORG_MESSAGE } from '@bike4mind/server-utils/billing/apiKeyBillingOrg';

export type PublicationPolicyContext = {
  tier?: PublishScopeTier;
  scopeId?: string;
  source?: { artifactId?: string; sessionId?: string; fabFileId?: string };
  /** The page owner; read only with a credential. */
  ownerId?: string;
  /** Set when the caller used an API key or connector grant (see server/publish/publicationCredential.ts). */
  credential?: PublicationCredential;
};

export type PublicationCredential = {
  billingOrganizationId: string | null;
  keyId?: string;
  /** Widest audience the key may open a page to without its owner's confirmation (exposureCeiling.ts). */
  exposureCeiling?: ApiKeyExposureCeiling;
  /**
   * Set only by executeMcpConfirmation.ts when it runs an approved action: lets exactly that operation, on
   * exactly the frozen state, past the ceiling. Never derived from a request.
   */
  confirmation?: { id: string; operation: McpConfirmationOperation; frozen: Record<string, unknown> };
};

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

const POLICY_ERROR_CODES: Record<string, string> = {
  [PUBLIC_SHARING_BLOCKED]: PUBLIC_SHARING_BLOCKED_ERROR_CODE,
  [EXTERNAL_SHARING_BLOCKED]: EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
};

/**
 * Throws a 403 with `errorCode` public_sharing_blocked / external_sharing_blocked when an organization
 * refuses the public link, so every publish route (v1, legacy, CLI) reports the same refusal. A credential
 * whose billing organization is gone is a 400 with billing_organization_unavailable (re-mint the key).
 */
export async function assertPublicationPublicLink(context: PublicationPolicyContext): Promise<void> {
  const billingOrganizationId = context.credential?.billingOrganizationId;
  if (billingOrganizationId && !(await organizationRepository.findById(billingOrganizationId))) {
    throw new BadRequestError(MISSING_ORG_MESSAGE, { errorCode: BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE });
  }
  for (const id of await publicationOrganizationIds(context)) {
    try {
      await assertOrganizationPublicLink(id);
    } catch (error) {
      if (!(error instanceof ForbiddenError) || !POLICY_ERROR_CODES[error.message]) throw error;
      throw new ForbiddenError(error.message, {
        ...error.additionalInfo,
        errorCode: POLICY_ERROR_CODES[error.message],
      });
    }
  }
}
