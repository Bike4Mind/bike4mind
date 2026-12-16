import { buildDataLakeAccessContext, type AccessContext, type IDataLakeDocument } from '@bike4mind/common';
import { isPlatformLake } from '@bike4mind/services/dataLakeService/assertLakeAccess';
import { loadActiveLakeGrants } from '@bike4mind/services/dataLakeService/authorizeLakeManage';
import { classifyLakeAccess } from '@bike4mind/services/dataLakeService/classifyLakeAccess';
import { lakeMemoryOwnerId } from '@bike4mind/services/dataLakeService/lakeMemoryOwnerId';
import { dataLakeAccessGrantRepository } from '@bike4mind/database/models/ai/DataLakeAccessGrantModel';
import { dataLakeRepository } from '@bike4mind/database/models/ai/DataLakeModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { getUserEntitlements, toEntitlementUser } from '../entitlements/index';
import { fabFileRepository } from '@bike4mind/database/models/content/FabFileModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import type { RetrievalExclusionOptions } from '@bike4mind/utils/retrievalExclusion';
import { resolveEffectiveEmbeddingModel } from '../embeddings/effectiveEmbeddingModel';
import { recallLakeMemory, type AccessibleLake, type LakeBeliefRecall } from './recallLakeMemory';
import { createReachableSourcesResolver, createLakeMemberSourcesResolver } from './lakeSourceReachability';

/**
 * App-layer wiring for the `recallLakeMemory` the chat service injects (#1440). Adapts the core
 * feature's high-level call - the user's entitled `datalake:` tags plus the session retrieval filter -
 * into the principal-generic core read:
 *  1. resolve each tag to its lake's DEK owner (`lakeMemoryOwnerId`);
 *  2. build the FabFile-backed source-reachability resolver, scoped to the FAB chunk vector space
 *     the corpus was ACTUALLY written in (`defaultEmbeddingModel` resolved through the credential
 *     table, which is not the same string on a stage that fell back to the keyless embedder) and the
 *     session's retrieval filter;
 *  3. delegate to `recallLakeMemory`.
 *
 * The query vector space for reachability is the FAB chunk space, NOT the memento space the beliefs
 * are recalled in: reachability asks whether `search_knowledge_base` can surface the SOURCE DOC, whose
 * vectors live in the FabFile chunk index.
 */
export async function recallLakeMemoryForSession(input: {
  userId: string;
  query: string;
  dataLakeTags: string[];
  retrievalFilter?: RetrievalExclusionOptions;
  /** See `trustedLakesOnly` on `IChatCompletionServiceOptions['recallLakeMemory']`. */
  trustedLakesOnly: boolean;
  /** Belief budget for the turn (`lakeMemoryRecallK`), resolved by the caller. */
  k: number;
}): Promise<LakeBeliefRecall[]> {
  if (input.dataLakeTags.length === 0 || !input.query.trim()) return [];

  const memberOrgIds = input.trustedLakesOnly
    ? new Set(await organizationRepository.findMembershipOrgIds(input.userId))
    : undefined;
  const isTrusted = (lake: { createdByUserId?: unknown; organizationId?: unknown }) =>
    String(lake.createdByUserId) === input.userId ||
    (lake.organizationId != null && !!memberOrgIds?.has(String(lake.organizationId)));

  let accessContext: Promise<AccessContext> | undefined;
  const readAccessContext = () => (accessContext ??= loadAccessContext(input.userId));
  const canReadPlatformLake = async (lake: IDataLakeDocument) => {
    try {
      const [ctx, grants] = await Promise.all([
        readAccessContext(),
        loadActiveLakeGrants(lake, { db: { dataLakeAccessGrants: dataLakeAccessGrantRepository } }),
      ]);
      return classifyLakeAccess(lake, ctx, grants).allowed;
    } catch {
      // Fail closed per lake so one unreadable platform lake does not drop recall for the others.
      return false;
    }
  };

  const lakes = (
    await Promise.all(
      input.dataLakeTags.map(async (datalakeTag): Promise<AccessibleLake | null> => {
        // `findByDatalakeTag` is a bare tag lookup with no status/deletedAt filter, whereas the
        // authorizing access query only admits `status: 'active'` lakes. Re-apply that gate here so a
        // lake archived or soft-deleted MID-SESSION stops decrypting memory the moment it leaves the
        // active set - otherwise the read would outlive the authorization that granted it.
        // `status` is the lake's lifecycle state: only 'active' is authorized to read (draft, archived,
        // deleting, and deleted all fall out here), matching the authorizing access query.
        // lakeMemoryEnabled !== true (rather than !lakeMemoryEnabled) is deliberate: this repository
        // read is unprojected (see DataLakeModel.ts), so a future `.select()` allow-list here would
        // otherwise fail this check CLOSED for every lake and silently disable the feature outright.
        const lake = await dataLakeRepository.findByDatalakeTag(datalakeTag);
        if (!lake?.createdByUserId || lake.status !== 'active' || lake.lakeMemoryEnabled !== true) return null;
        if (isPlatformLake(lake)) {
          // Never ambient: a platform lake's memory recalls only when the session named it.
          if (input.trustedLakesOnly || !(await canReadPlatformLake(lake))) return null;
        } else if (memberOrgIds && !isTrusted(lake)) return null;
        return { datalakeTag, ownerUserId: lakeMemoryOwnerId(lake) };
      })
    )
  ).filter((lake): lake is AccessibleLake => lake !== null);
  if (lakes.length === 0) return [];

  // Resolved through the credential table, not read raw: on a stage that holds no key for the
  // configured model the vectorizer stamped its corpus with the keyless model it fell back to, so
  // comparing source labels against the advertised setting makes EVERY correctly-embedded doc look
  // like it lives in a foreign vector space - and `isFabFileCitable` then drops every citation, so
  // recall returns nothing on exactly the stages the fallback exists to keep working. Undefined
  // means no query vector can be produced at all, which the resolver below already reads as "the
  // semantic arm cannot run, nothing citable".
  const queryEmbeddingModel = await resolveEffectiveEmbeddingModel(input.userId);

  const resolveReachableSources = createReachableSourcesResolver({
    fabfiles: fabFileRepository,
    queryEmbeddingModel,
    retrievalFilter: input.retrievalFilter,
  });

  return recallLakeMemory({
    userId: input.userId,
    query: input.query,
    lakes,
    resolveReachableSources,
    resolveMemberSources: createLakeMemberSourcesResolver({
      fabfiles: fabFileRepository,
      dataLakes: dataLakeRepository,
    }),
    k: input.k,
  });
}

async function loadAccessContext(userId: string): Promise<AccessContext> {
  const user = await userRepository.findById(userId);
  if (!user) throw new Error('Lake memory recall user is missing');
  return buildDataLakeAccessContext(user, {
    membershipOrgIds: () => organizationRepository.findMembershipOrgIds(userId),
    entitlementKeys: () => getUserEntitlements(toEntitlementUser(user)),
    administeredOrgIds: () => organizationRepository.findIdsWithAdminRights(userId),
  });
}
