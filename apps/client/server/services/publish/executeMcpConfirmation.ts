import {
  ApiKeyScope,
  type McpConfirmationResource,
  PENDING_ACTION_ALREADY_RESOLVED_ERROR_CODE,
  PENDING_ACTION_EXPIRED_ERROR_CODE,
  startAgentExecutionContract,
} from '@bike4mind/common';
import { recordFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
import { User, mcpConfirmationRepository, type McpConfirmation } from '@bike4mind/database';
import { userApiKeyRepository } from '@bike4mind/database/auth';
import type { Logger } from '@bike4mind/observability';
import { userApiKeyService } from '@bike4mind/services';
import ability from '@bike4mind/server-utils/auth/ability';
import { apiKeyGrantsAdmin, withholdAdminRole } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { assertAccountStateUsable } from '@bike4mind/server-utils/auth/assertAccountStateUsable';
import { resolveRoleAdminPermissions } from '@bike4mind/server-utils/auth/adminRoles';
import { assertApiKeyScope, type ScopedRequest } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { resolveApiKeyAccessTier } from '@bike4mind/server-utils/utils/apiKeyAccessGate';
import { narrowKeyToNonSpending } from '@bike4mind/server-utils/utils/apiKeyNonSpendingScopes';
import { resolveUntrustedKeyLimits } from '@bike4mind/server-utils/utils/apiKeyTrust';
import { ConflictError, HTTPError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { getPublishedArtifactsStorage } from '@bike4mind/server-utils/utils/storage/index';
import { assertOutboundActionAllowed } from '@server/auth/assertOutboundActionAllowed';
import { apiKeyBillingOrgId } from '@server/billing/apiKeyBillingOrg';
import { loadArtifactForPublish } from '@server/artifacts/publishStoredArtifactHelpers';
import { toBundlePublisher } from '@server/publish/v1PublishedPageRoute';
import { createAnnotation, updateAnnotation } from './annotations';
import { deletePublishedPage, updatePublishedPage, type PublishedPagePatch } from './managePublishedPages';
import type { PublicationCredential } from './organizationPolicy';
import { finalizeBundle } from './publishBundle';
import { refundPublishAction } from './publishRateLimit';
import {
  publishStoredArtifact,
  republishStoredArtifact,
  unpublishStoredArtifact,
  type StoredAccessGate,
} from './publishStoredArtifact';
import { buildPublishFileSourceResolver } from './resolvePublishFileSource';
import { restorePublishedVersion } from './restorePublishedVersion';
import { absoluteShareLinkUrl, createShareLink } from './shareLinks';

/**
 * Answers an API key's frozen publish action (exposureCeiling.ts) for its owner. Approve claims the action
 * once, re-validates the key, rebuilds the owner as that key would see them, and replays the operation through
 * the same service a key request reaches, so ownership, org policy and the trust gate run again there. The
 * service accepts the replay only on unchanged frozen state. The approver's session only says "yes": nothing
 * of its own authority reaches the replay.
 */

/** Reported in a failed action's `errorCode` (`error_code` on the poll) when the key that asked for it can no longer act. */
export const CREDENTIAL_REVOKED_ERROR_CODE = 'credential_revoked';

type Params = Record<string, unknown>;
type McpConfirmationAccess =
  { userId: string } | { apiKeyInfo: NonNullable<ScopedRequest['apiKeyInfo']> & { keyId: string } };

/** The poll view of an action, shared by the key's poll and the owner's answer. */
export function toMcpConfirmationResource(doc: McpConfirmation): McpConfirmationResource {
  return {
    id: doc._id,
    status: doc.status,
    operation: doc.operation,
    public_id: doc.publicId,
    summary: doc.summary,
    expires_at: doc.expiresAt.toISOString(),
    result: doc.result ?? undefined,
    error_code: doc.errorCode ?? undefined,
    error: doc.error ?? undefined,
  };
}

/**
 * Hands back the allowance an upload took for a publish that will now never run. Each finalize of one draft
 * freezes its own action around the draft's single allowance entry, so the entry stays counted while a
 * sibling action holding it may still run, runs, ran or may have run (McpConfirmationModel `allowanceInUse`).
 * A finalize hold also keeps it counted once its draft manifest is gone: finalizeBundle deletes it on any
 * successful publish, including one through a credential that never froze an action. Otherwise the refund
 * retires the draft first, so the handed-back entry can never cover a later finalize of it.
 */
async function refundAllowance(doc: McpConfirmation): Promise<void> {
  if (!doc.allowanceActionId) return;
  if (await mcpConfirmationRepository.allowanceInUse(doc.userId, doc.allowanceActionId, doc._id)) return;
  if (doc.operation === 'finalize' && !(await retireUnpublishedDraft(doc))) return;
  await refundPublishAction(doc.userId, doc.allowanceActionId);
}

/**
 * Deletes a still-unpublished draft's manifest, so a later finalize gets `draft_not_found`. False when the
 * draft was published or lapsed, and when either step fails: an unsure answer keeps the entry counted.
 */
async function retireUnpublishedDraft(doc: McpConfirmation): Promise<boolean> {
  const draftId = (doc.frozen.params as Params | undefined)?.draftId;
  if (typeof draftId !== 'string') return false;
  const key = `drafts/${draftId}/_manifest.json`;
  const storage = getPublishedArtifactsStorage();
  try {
    // HEAD first: a delete of a missing key succeeds, so it alone cannot tell a published draft from a live one.
    await storage.getMetadata(key);
    await storage.delete(key);
    return true;
  } catch {
    return false;
  }
}

/** The scopes a key must hold one of to poll or withdraw its action. */
const pollScopes = (doc: McpConfirmation): readonly string[] => {
  if (doc.operation === 'startAgentExecution') return startAgentExecutionContract.scopes;
  if (doc.operation === 'deleteFunction') return [ApiKeyScope.FUNCTIONS_AUTHOR];
  if (doc.operation === 'addDataLakeFile') return [ApiKeyScope.DATALAKE_WRITE];
  return [ApiKeyScope.ARTIFACTS_PUBLISH];
};

/**
 * Loads an action for `access`, expiring it on the way if it lapsed (refunding once, for whichever caller
 * wins the update). An action left `executing` by a request that died is settled `failed` with
 * `outcome_unknown` and is not refunded, since its replay may have published. Anyone else's action is a
 * 404, exactly like a missing one.
 */
export async function loadMcpConfirmation(id: string, access: McpConfirmationAccess): Promise<McpConfirmation> {
  const doc = await mcpConfirmationRepository.findById(id);
  const visible =
    doc && ('userId' in access ? doc.userId === access.userId : doc.credentialKeyId === access.apiKeyInfo.keyId);
  if (!doc || !visible) throw new NotFoundError('Confirmation not found');
  if ('apiKeyInfo' in access) {
    const scopes = pollScopes(doc);
    assertApiKeyScope(access, [...scopes], `This confirmation requires ${scopes.join(' or ')}.`);
  }
  if (doc.status === 'pending' && doc.expiresAt <= new Date()) {
    const expired = await mcpConfirmationRepository.expireIfDue(id);
    if (expired) await refundAllowance(expired);
    return (await mcpConfirmationRepository.findById(id)) ?? doc;
  }
  if (doc.status === 'executing') {
    const failed = await mcpConfirmationRepository.failIfStuck(id);
    if (failed) return failed;
  }
  return doc;
}

function notAnswerable(doc: McpConfirmation): never {
  // Still `pending` here means it lapsed between the load and the conditional update, which then missed it.
  if (doc.status === 'expired' || doc.status === 'pending') {
    throw new ConflictError('This action expired before it was answered', {
      errorCode: PENDING_ACTION_EXPIRED_ERROR_CODE,
    });
  }
  throw new ConflictError(`This action was already ${doc.status}`, {
    errorCode: PENDING_ACTION_ALREADY_RESOLVED_ERROR_CODE,
    status: doc.status,
  });
}

/** Withdraws a pending action: by the key that asked for it, or by its owner. */
export async function withdrawMcpConfirmation(id: string, by: McpConfirmationAccess): Promise<McpConfirmation> {
  const doc = await loadMcpConfirmation(id, by);
  const withdrawn = await mcpConfirmationRepository.withdraw(
    id,
    'apiKeyInfo' in by ? { credentialKeyId: by.apiKeyInfo.keyId } : by
  );
  if (!withdrawn) notAnswerable((await mcpConfirmationRepository.findById(id)) ?? doc);
  await refundAllowance(withdrawn);
  return withdrawn;
}

export async function denyMcpConfirmation(id: string, approverId: string): Promise<McpConfirmation> {
  const doc = await loadMcpConfirmation(id, { userId: approverId });
  const declined = await mcpConfirmationRepository.decline(id, approverId);
  if (!declined) notAnswerable((await mcpConfirmationRepository.findById(id)) ?? doc);
  await refundAllowance(declined);
  return declined;
}

/** The scopes the key must still hold one of for its action to replay: those its original route required. */
const requiredScopes = (doc: McpConfirmation): readonly string[] => {
  if (doc.operation === 'deleteSession') return [ApiKeyScope.WRITE_NOTEBOOKS];
  return pollScopes(doc);
};

const credentialRevoked = () =>
  new ConflictError('The API key that asked for this action is no longer valid', {
    errorCode: CREDENTIAL_REVOKED_ERROR_CODE,
  });

/**
 * The owner as the key would act: the account gates apiKeyAuth applies, and no admin role unless the key
 * holds the admin scope. Throws when the key or its owner can no longer act.
 */
async function loadKeyActor(doc: McpConfirmation) {
  const key = await userApiKeyService.validateUserApiKeyById(
    doc.credentialKeyId,
    { db: { userApiKeys: userApiKeyRepository } },
    { recordUse: false }
  );
  const held = key.scopes;
  if (!key.isValid || key.userId !== doc.userId || !held) throw credentialRevoked();
  const user = await User.findById(doc.userId);
  if (!user) throw new NotFoundError('Confirmation not found');
  assertAccountStateUsable(user);
  await resolveRoleAdminPermissions(user);
  // The same tier apiKeyAuth applies, so a key it narrows to non-spending scopes replays on that narrowed grant
  // (artifacts:publish survives narrowing) rather than reading as revoked.
  const accessTier = await resolveApiKeyAccessTier(user, key);
  if (accessTier === 'none') throw credentialRevoked();
  const grant =
    accessTier === 'nonSpending'
      ? narrowKeyToNonSpending(held)
      : { scopes: held, exposureCeiling: key.exposureCeiling };
  // Checked on the narrowed grant, as apiKeyAuth checks the route's scopes, so a key that lost paid standing
  // cannot replay an action (an agent run) its route would now refuse.
  if (!requiredScopes(doc).some(scope => grant.scopes.includes(scope))) throw credentialRevoked();
  // The limits apiKeyAuth puts on this key's requests, so a replayed run is admitted as the route's would be.
  // Judged before the admin role is withheld, as apiKeyAuth does: trust is about the account, not the key.
  const { ownerUntrusted, unpaidAccountLimits } = await resolveUntrustedKeyLimits(user, {
    rateLimit: key.rateLimit!,
    billingOwnerType: key.billingOwnerType,
    oauthExchangeClientId: key.oauthExchangeClientId,
  });
  if (!apiKeyGrantsAdmin(grant.scopes)) withholdAdminRole(user);
  const credential: PublicationCredential = {
    billingOrganizationId: apiKeyBillingOrgId(key),
    keyId: key.keyId,
    exposureCeiling: grant.exposureCeiling,
    confirmation: { id: doc._id, operation: doc.operation, frozen: doc.frozen },
  };
  return {
    user,
    credential,
    apiKeyInfo: {
      keyId: key.keyId!,
      scopes: grant.scopes,
      billingOwnerType: key.billingOwnerType,
      organizationId: key.organizationId,
      ...(key.explicitScopeOnly && { explicitScopeOnly: true }),
      // Carried so a replayed agent run is denied the lake-write tools, as the key's own request is.
      ...(grant.exposureCeiling && { exposureCeiling: grant.exposureCeiling }),
      ownerUntrusted,
      ...(unpaidAccountLimits && { unpaidAccountLimits }),
    },
  };
}

/** Replays the frozen operation through its service and returns what the key's poll reports. */
async function replay(doc: McpConfirmation, logger: Logger): Promise<Record<string, unknown>> {
  const { user, credential, apiKeyInfo } = await loadKeyActor(doc);
  if (doc.operation === 'deleteSession') {
    const { deleteOwnSession } = await import('@server/sessions/deleteOwnSession');
    const sessionId = String((doc.frozen.params as Params | undefined)?.sessionId);
    // The ability the key's own request would carry, so the delete event is attributed as the route's is.
    const { newLastNotebookId } = await deleteOwnSession(String(user.id), sessionId, {
      logger,
      ability: ability(user),
    });
    return { session_id: sessionId, new_last_notebook_id: newLastNotebookId };
  }
  if (doc.operation === 'startAgentExecution') {
    assertAiAccessAllowed(user);
    await assertOutboundActionAllowed(user);
    const { replayAgentRunConfirmation } = await import('./agentRunConfirmation');
    return replayAgentRunConfirmation(String(user.id), (doc.frozen as { params?: unknown }).params, apiKeyInfo, logger);
  }
  if (doc.operation === 'deleteFunction') {
    const [{ assertFunctionsEnabled }, { deleteCallableFunction }] = await Promise.all([
      import('@server/callableFunctions/publicFunctions'),
      import('@bike4mind/server-utils/callableFunctions/registry'),
    ]);
    const functionId = String((doc.frozen.params as Params | undefined)?.functionId);
    await assertFunctionsEnabled(user);
    await deleteCallableFunction(user, functionId);
    return { function_id: functionId };
  }
  if (doc.operation === 'addDataLakeFile') {
    const { replayLakeFileConfirmation } = await import('./lakeFileConfirmation');
    return replayLakeFileConfirmation(user, doc.frozen.params as Params | undefined, apiKeyInfo, logger);
  }
  await assertOutboundActionAllowed(user);
  const params = (doc.frozen.params ?? {}) as Params;
  const publicId = doc.publicId ?? '';
  const userId = String(user.id);

  switch (doc.operation) {
    case 'finalize': {
      const published = await finalizeBundle({
        user: toBundlePublisher(user),
        logger,
        draftId: String(params.draftId),
        resolveFileSource: buildPublishFileSourceResolver({ user, logger, apiKeyInfo }),
        credential,
      });
      if (published.firstPublish) await recordFeatureUsed({ feature: 'artifact_published', userId }, logger);
      return { public_id: published.publicId };
    }
    case 'publishStored': {
      const { artifact, content } = await loadArtifactForPublish(userId, String(params.artifactId));
      const page = await publishStoredArtifact({
        user,
        artifact,
        content,
        logger,
        credential,
        slug: params.slug as string,
        visibility: params.visibility as Parameters<typeof publishStoredArtifact>[0]['visibility'],
        accessGate: (params.accessGate as StoredAccessGate | null) ?? undefined,
      });
      await recordFeatureUsed({ feature: 'artifact_published', userId }, logger);
      return { public_id: page.publicId };
    }
    case 'republishStored': {
      const { artifact, content } = await loadArtifactForPublish(userId, String(params.artifactId));
      // Older confirmations froze no page id; they refresh the newest page, as the original call did.
      const target = typeof params.publicId === 'string' ? params.publicId : undefined;
      const page = await republishStoredArtifact({ user, artifact, content, logger, credential, publicId: target });
      return { public_id: page.publicId };
    }
    case 'updateSettings':
      await updatePublishedPage({ user, logger, publicId, patch: params.patch as PublishedPagePatch, credential });
      return { public_id: publicId };
    case 'createShareLink': {
      const created = await createShareLink({
        user,
        logger,
        publicId,
        regenerate: params.regenerate === true,
        additional: params.additional === true,
        expiresAt: params.expiresAt ?? undefined,
        credential,
      });
      return { public_id: publicId, share_link_id: created.id, share_url: absoluteShareLinkUrl(created.shareUrl) };
    }
    case 'restore':
      await restorePublishedVersion({
        user,
        logger,
        publicId,
        sha: (params.sha as string | null) ?? undefined,
        credential,
      });
      return { public_id: publicId };
    case 'unpublish':
      await deletePublishedPage({ user, logger, publicId, credential });
      return { public_id: publicId };
    case 'unpublishStored':
      await unpublishStoredArtifact({ user, artifactId: String(params.artifactId), logger, credential });
      return { public_id: publicId };
    case 'createComment': {
      const created = await createAnnotation({
        user,
        logger,
        publicId,
        input: params.input as Parameters<typeof createAnnotation>[0]['input'],
        credential,
      });
      return { public_id: publicId, comment_id: created.id };
    }
    case 'updateComment': {
      const updated = await updateAnnotation({
        user,
        publicId,
        id: String(params.id),
        input: params.input as Parameters<typeof updateAnnotation>[0]['input'],
        credential,
      });
      return { public_id: publicId, comment_id: updated.id };
    }
  }
}

/**
 * Runs an approved action exactly once. Resolves to the settled row whether the replay succeeded or not;
 * throws only for an action the approver may not answer (404) or one that is no longer pending (409).
 */
export async function approveMcpConfirmation(id: string, approverId: string, logger: Logger): Promise<McpConfirmation> {
  const doc = await loadMcpConfirmation(id, { userId: approverId });
  const claimed = await mcpConfirmationRepository.claim(id, approverId);
  if (!claimed) notAnswerable((await mcpConfirmationRepository.findById(id)) ?? doc);

  let result: Record<string, unknown>;
  try {
    result = await replay(claimed, logger);
  } catch (error) {
    const code =
      error instanceof HTTPError && typeof error.additionalInfo?.errorCode === 'string'
        ? error.additionalInfo.errorCode
        : null;
    if (!(error instanceof HTTPError)) logger.error(`[PUBLISH] confirmed action ${id} failed`, error);
    // The replay threw, so the refund is owed even if recording the failure does not land.
    try {
      await mcpConfirmationRepository.settle(id, {
        status: 'failed',
        errorCode: code,
        error: error instanceof HTTPError ? error.message : 'The action failed',
      });
    } catch (settleError) {
      logger.error(`[PUBLISH] confirmed action ${id} failed and could not be recorded`, settleError);
    }
    await refundAllowance(claimed);
    return (await mcpConfirmationRepository.findById(id)) ?? claimed;
  }
  // Outside the replay's try: the action ran, so a failed settle must neither refund nor report it failed.
  // The row stays `executing` until loadMcpConfirmation settles it `outcome_unknown`.
  try {
    await mcpConfirmationRepository.settle(id, { status: 'approved', result });
  } catch (error) {
    logger.error(`[PUBLISH] confirmed action ${id} ran but could not be recorded`, error);
  }
  return (await mcpConfirmationRepository.findById(id)) ?? claimed;
}
