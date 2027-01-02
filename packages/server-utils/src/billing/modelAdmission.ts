import {
  readOrgModelPolicy,
  type FreeTierCall,
  type IUserDocument,
  type ModelInfo,
  type ReadOrgModelPolicy,
} from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import {
  createModelAdmission as createSharedModelAdmission,
  loadFreeTierAllowedModels,
  loadModelConfigurations,
  type ModelAdmission,
  type ModelAdmissionInput,
} from '@bike4mind/services/llm/modelAdmission';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { recordPaidPlanRefusal } from './userLimitEvents';
import { getUserEntitlements } from '../entitlements/index';

/**
 * Model admission for one user: delegates to the single implementation in
 * b4m-core/services/src/llm/modelAdmission.ts (shared with ChatCompletionInvoke, the fallback chain,
 * executeCompletion and the agent executor). Pass the resolved catalog so a disabled model, or an
 * unpriced text model while credits are enforced, is refused too. `systemModel` skips the per-user
 * picker access rules and the free-tier gate for a model the platform chose (the operations model, a fixed default).
 * `feature` and `viaApiKey` apply that feature's free-tier rule; without a feature the platform allowlist decides.
 * `organizationId` applies that org's model policy; a system model skips it, since the org did not pick it.
 */
export async function createModelAdmission(
  user: IUserDocument,
  models?: ModelInfo[],
  systemModel = false,
  opts: FreeTierCall & {
    featureAdminRoleWithheld?: boolean;
    organizationId?: string | null;
    getOrgModelBackend?: ModelAdmissionInput['getOrgModelBackend'];
    /** See ModelAdmissionInput.grantedModelId. */
    grantedModelId?: string;
    /** Trusted parsed snapshot already loaded for this execution; explicit null is unrestricted. */
    orgModelPolicy?: ReadOrgModelPolicy;
  } = {}
): Promise<ModelAdmission> {
  const [configs, enforceCredits, freeTierAllowedModels, org] = await Promise.all([
    systemModel ? [] : loadModelConfigurations(adminSettingsRepository),
    isCreditsEnforced(),
    systemModel ? undefined : loadFreeTierAllowedModels(adminSettingsRepository),
    systemModel || opts.orgModelPolicy !== undefined || !opts.organizationId
      ? null
      : organizationRepository.findById(opts.organizationId),
  ]);
  const admission = createSharedModelAdmission({
    user,
    configs,
    getEntitlements: () => getUserEntitlements(user),
    models,
    enforceCredits,
    freeTierAllowedModels,
    grantedModelId: opts.grantedModelId,
    call: { feature: opts.feature, viaApiKey: opts.viaApiKey, directApi: opts.directApi },
    featureAdminRoleWithheld: opts.featureAdminRoleWithheld,
    orgModelPolicy: systemModel
      ? null
      : opts.orgModelPolicy === undefined
        ? readOrgModelPolicy(org?.modelPolicy)
        : opts.orgModelPolicy,
    getOrgModelBackend: opts.getOrgModelBackend,
  });
  return {
    admits: (modelId, options) => admission.admits(modelId, options),
    async assert(modelId, options) {
      try {
        await admission.assert(modelId, options);
      } catch (error) {
        await recordPaidPlanRefusal(user.id, modelId, error);
        throw error;
      }
    },
  };
}

export async function isCreditsEnforced(): Promise<boolean> {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['enforceCredits'], skipCache: true }
  );
  return Boolean(getSettingsValue('enforceCredits', settings));
}
