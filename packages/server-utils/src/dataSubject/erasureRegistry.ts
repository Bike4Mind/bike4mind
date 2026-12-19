import { mongoose, purgeOrgFeedbackSummaryAttempts, purgeEmailAnalysisAttempts } from '@bike4mind/database';
import { purgeActivityReportAdmissions } from '../services/activityInsightsReportAdmission';
import { retainDeletedSignupTraces } from '../auth/signupNetworkLimits';
import { deleteReviewsOfOwnedCallableFunctions } from '../callableFunctions/reviews';
import { purgeUserInstalledAppFiles } from '../installedApps/installedAppAdapters';
import { purgeUserPublishedArtifacts } from '../services/publish/purgeUserPublishedArtifacts';
import type { ErasureRegistry, ErasureStage } from '../users/completeAccountDeletion';
import { DATA_HOLDER_REGISTRY, assertContributedRegistryValid, findUnclassifiedModels } from './registry/index';
import { isShadowedCollectionAlias, type DataHolder, type DataHolderRegistry } from './types';
import { SubjectErasureExecutor } from './subjectErasureExecutor';
import { SubjectErasurePlan, unerased } from './subjectErasurePlan';
import { assertEveryModelClassified } from './subjectMatcher';

/**
 * The functions a holder's `beforeErasure` names, by name. Each is idempotent: the account purge
 * (purgeAccountContent.ts) also runs them, ahead of its own deletes that would leave them nothing to read.
 */
export const BEFORE_ERASURE_HOOKS: Readonly<Record<string, (userId: string) => Promise<unknown>>> = {
  purgeUserPublishedArtifacts: userId => purgeUserPublishedArtifacts(userId, { deletedBy: userId }),
  retainDeletedSignupTraces,
  purgeActivityReportAdmissions,
  purgeOrgFeedbackSummaryAttempts,
  purgeEmailAnalysisAttempts,
  deleteReviewsOfOwnedCallableFunctions,
  purgeUserInstalledAppFiles,
};

function beforeErasureHooks(): string[] {
  const names = Object.values(DATA_HOLDER_REGISTRY).flatMap(holder =>
    holder.kind === 'holder' ? (holder.beforeErasure ?? []) : []
  );
  return [...new Set(names)];
}

/** The registry split at `afterSubjectDeleted`: the references written before the user row goes, or only those after. */
function registryForStage(stage: ErasureStage, registry: DataHolderRegistry = DATA_HOLDER_REGISTRY) {
  const after = stage === 'afterDelete';
  const staged: Record<string, DataHolder> = {};
  for (const [model, holder] of Object.entries(registry)) {
    // Use the full registry because the canonical holder may have no references in this stage.
    if (isShadowedCollectionAlias(holder, registry)) continue;
    if (holder.kind !== 'holder') {
      if (!after) staged[model] = holder;
      continue;
    }
    const [first, ...rest] = holder.references.filter(reference => Boolean(reference.afterSubjectDeleted) === after);
    if (first) staged[model] = { ...holder, references: [first, ...rest] };
    else if (!after) throw new Error(`${model} has only references written after the user row is deleted`);
  }
  return staged;
}

/** The data holder registry the account purge (completeAccountDeletion.ts) plans, erases and checks against. */
export const erasureRegistry: ErasureRegistry = {
  assertReady: assertContributedRegistryValid,
  async scope(subject, assertLease) {
    assertEveryModelClassified(mongoose.modelNames());
    return new SubjectErasurePlan(subject).collections(assertLease);
  },
  // No classification check here: it would block self-serve deletion on a deploy that registers
  // models outside this registry. Only registry holders are walked; audit lists the rest as unclassified.
  async erase(subject, assertLease, stage, session) {
    assertContributedRegistryValid();
    if (stage === 'afterDelete') {
      await new SubjectErasureExecutor(subject, assertLease, registryForStage(stage), session).run();
      return;
    }
    // The hooks erase per account; a person without one has nothing for them to reach.
    const { userId } = subject;
    if (userId) {
      for (const name of beforeErasureHooks()) {
        const hook = BEFORE_ERASURE_HOOKS[name];
        if (!hook) throw new Error(`No beforeErasure function is registered under ${name}`);
        await assertLease();
        await hook(userId);
      }
    }
    const registry = stage ? registryForStage(stage) : DATA_HOLDER_REGISTRY;
    await new SubjectErasureExecutor(subject, assertLease, registry).run();
  },
  async audit(subject) {
    assertContributedRegistryValid();
    // A model the registry does not classify was not checked, so it is listed rather than passed over.
    const unclassified = findUnclassifiedModels(mongoose.modelNames());
    const remaining = unerased(await new SubjectErasurePlan(subject).collections());
    return { remaining, unclassified };
  },
};
